import {
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  HttpCode,
  Inject,
  NotFoundException,
  Param,
  Post,
  Put,
  Req,
  Res,
} from "@nestjs/common";
import { withTenant, type PrismaClient } from "@salon/db";
import { Public, ZodPipe } from "@salon/server-kit";
import { type PaymentConnectionInput, paymentConnectionSchema } from "@salon/shared";
import type { FastifyReply, FastifyRequest } from "fastify";
import type { Redis } from "ioredis";
import { Auth, type AuthContext, RequirePerm, type TenantAuth } from "../../common/auth-context";
import { NoImpersonation } from "../../common/impersonation";
import type { Env } from "../../env";
import { ENV, PRISMA, REDIS } from "../../infra/infra.module";
import { FAKE_REFUNDS, fakeSession, markFakeSession, razorpayEvent, stripeEvent } from "./fake";
import { PaymentsService } from "./payments.service";

/** Settings → Payments: the salon's own Stripe or Razorpay account. Owners and managers (settings.manage). */
@Controller("payments")
export class PaymentsController {
  constructor(private readonly payments: PaymentsService) {}

  @RequirePerm("settings.manage")
  @Get("connection")
  connection(@Auth() a: AuthContext) {
    return this.payments.connection(a as TenantAuth);
  }

  @RequirePerm("settings.manage")
  @NoImpersonation()
  @Put("connection")
  connect(
    @Auth() a: AuthContext,
    @Body(new ZodPipe(paymentConnectionSchema)) body: PaymentConnectionInput,
  ) {
    return this.payments.connect(a as TenantAuth, body);
  }

  @RequirePerm("settings.manage")
  @NoImpersonation()
  @Delete("connection")
  disconnect(@Auth() a: AuthContext) {
    return this.payments.disconnect(a as TenantAuth);
  }
}

/** PLAN.md §7 "Webhooks in": the provider calls this with the raw, signed body. */
@Public()
@Controller("webhooks")
export class PaymentWebhooksController {
  constructor(private readonly payments: PaymentsService) {}

  @Post(":provider/:tenantId")
  @HttpCode(200)
  webhook(
    @Param("provider") provider: string,
    @Param("tenantId") tenantId: string,
    @Req() req: FastifyRequest & { rawBody?: Buffer },
    @Headers() headers: Record<string, string | string[] | undefined>,
  ) {
    return this.payments.webhook(provider, tenantId, req.rawBody, headers);
  }
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/**
 * PAYMENTS_MODE=fake: the provider's checkout page, played locally. Pay signs the provider's webhook with the salon's
 * secret and sends it through the real webhook code, then returns to the booking site like the provider does. Answers
 * 404 in live mode and in production.
 */
@Public()
@Controller("dev/pay")
export class DevPayController {
  constructor(
    @Inject(ENV) private readonly env: Env,
    @Inject(REDIS) private readonly redis: Redis,
    @Inject(PRISMA) private readonly prisma: PrismaClient,
    private readonly payments: PaymentsService,
  ) {}

  private guard() {
    if (this.env.NODE_ENV === "production" || this.env.PAYMENTS_MODE !== "fake")
      throw new NotFoundException();
  }

  /** Refunds made in fake mode, newest first (for tests). */
  @Get("refunds")
  async refunds() {
    this.guard();
    return {
      data: (await this.redis.lrange(FAKE_REFUNDS, 0, 499)).map((r) => JSON.parse(r) as unknown),
    };
  }

  @Get(":id")
  async page(@Param("id") id: string, @Res() res: FastifyReply) {
    this.guard();
    const s = await fakeSession(this.redis, id);
    if (!s) throw new NotFoundException({ code: "NOT_FOUND", message: "No such checkout" });
    const amount = new Intl.NumberFormat("en-US", {
      style: "currency",
      currency: s.currency,
    }).format(s.amountCents / 100);
    const open = s.state === "open" && Date.now() < Date.parse(String(s.expiresAt));
    const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Test checkout</title></head><body>
<main>
<p><strong>Test checkout (${esc(s.provider)}, no real money)</strong></p>
<h1>${esc(amount)}</h1>
<p>${esc(s.description)}</p>
${
  open
    ? `<p><a id="pay" href="/api/v1/dev/pay/${esc(s.id)}/pay">Pay ${esc(amount)}</a></p><p><a id="cancel" href="/api/v1/dev/pay/${esc(s.id)}/cancel">Cancel and go back</a></p>`
    : `<p id="closed">This checkout is ${s.state === "paid" ? "already paid" : "closed"}.</p>`
}
</main></body></html>`;
    return res.type("text/html; charset=utf-8").send(html);
  }

  @Get(":id/pay")
  async pay(@Param("id") id: string, @Res() res: FastifyReply) {
    this.guard();
    const s = await fakeSession(this.redis, id);
    if (!s) throw new NotFoundException({ code: "NOT_FOUND", message: "No such checkout" });
    if (s.state !== "open" || Date.now() >= Date.parse(String(s.expiresAt)))
      return res.status(303).redirect(`/api/v1/dev/pay/${id}`);
    const act = await withTenant(this.prisma, s.tenantId, (tx) =>
      this.payments.active(tx, s.tenantId),
    );
    if (!act || act.provider !== s.provider)
      throw new NotFoundException({
        code: "NOT_FOUND",
        message: "Payments are no longer connected",
      });
    await markFakeSession(this.redis, s, "paid");
    const ev =
      s.provider === "stripe"
        ? stripeEvent((act.cfg as { webhookSecret: string }).webhookSecret, s)
        : razorpayEvent((act.cfg as { webhookSecret: string }).webhookSecret, s);
    await this.payments.webhook(s.provider, s.tenantId, ev.body, ev.headers);
    return res.status(303).redirect(s.successUrl);
  }

  @Get(":id/cancel")
  async cancel(@Param("id") id: string, @Res() res: FastifyReply) {
    this.guard();
    const s = await fakeSession(this.redis, id);
    if (!s) throw new NotFoundException({ code: "NOT_FOUND", message: "No such checkout" });
    return res.status(303).redirect(s.cancelUrl);
  }
}
