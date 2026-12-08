// SaaS billing routes (Phase 16, Dev A; PLAN.md §6 "Billing", §7 "Webhooks in"). Owner only (billing.manage). Every
// route here answers whatever the salon's billing state (@BillingAccess): a read-only or suspended salon can still see
// its plan and invoices and pay.
import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Post,
  Put,
  Req,
  Res,
  Inject,
} from "@nestjs/common";
import { Public, ZodPipe } from "@salon/server-kit";
import {
  type BillingAddonsInput,
  billingAddonsSchema,
  type BillingChangePlanInput,
  billingChangePlanSchema,
  type BillingCheckoutInput,
  billingCheckoutSchema,
  type BillingProviderName,
} from "@salon/shared";
import type { FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { Auth, type AuthContext, BillingAccess, RequirePerm, type TenantAuth } from "../../common/auth-context";
import type { Env } from "../../env";
import { ENV } from "../../infra/infra.module";
import { BillingService } from "./billing.service";

@BillingAccess()
@RequirePerm("billing.manage")
@Controller("billing")
export class BillingController {
  constructor(private readonly billing: BillingService) {}

  @Get("plans")
  plans(@Auth() a: AuthContext) {
    return this.billing.plans(a as TenantAuth);
  }

  @Get("subscription")
  summary(@Auth() a: AuthContext) {
    return this.billing.summary(a as TenantAuth);
  }

  @Post("checkout")
  @HttpCode(200)
  checkout(@Auth() a: AuthContext, @Body(new ZodPipe(billingCheckoutSchema)) body: BillingCheckoutInput) {
    return this.billing.checkout(a as TenantAuth, body);
  }

  /** Review item 3: the provider's page to pay an open invoice or change the card, in every state. */
  @Post("portal")
  @HttpCode(200)
  portal(@Auth() a: AuthContext) {
    return this.billing.portal(a as TenantAuth);
  }

  @Post("change-plan")
  @HttpCode(200)
  changePlan(@Auth() a: AuthContext, @Body(new ZodPipe(billingChangePlanSchema)) body: BillingChangePlanInput) {
    return this.billing.changePlan(a as TenantAuth, body);
  }

  @Post("cancel")
  @HttpCode(200)
  cancel(@Auth() a: AuthContext) {
    return this.billing.setCancel(a as TenantAuth, true);
  }

  @Post("resume")
  @HttpCode(200)
  resume(@Auth() a: AuthContext) {
    return this.billing.setCancel(a as TenantAuth, false);
  }

  @Put("addons")
  addons(@Auth() a: AuthContext, @Body(new ZodPipe(billingAddonsSchema)) body: BillingAddonsInput) {
    return this.billing.setAddons(a as TenantAuth, body);
  }

  @Get("invoices")
  invoices(@Auth() a: AuthContext) {
    return this.billing.invoices(a as TenantAuth);
  }

  @Get("invoices/:id/pdf")
  async pdf(@Auth() a: AuthContext, @Param("id", new ParseUUIDPipe()) id: string, @Res() reply: FastifyReply) {
    const r = await this.billing.invoicePdf(a as TenantAuth, id);
    // The receipts' headers (sales.controller.ts pdfReply).
    return reply
      .header("content-type", "application/pdf")
      .header("content-disposition", `inline; filename="${r.name}"`)
      .header("cache-control", "private, no-store")
      .header("x-content-type-options", "nosniff")
      .send(r.pdf);
  }
}

/**
 * PLAN.md §7: `POST /webhooks/stripe` and `/webhooks/razorpay`, the platform's billing account (one path each; the
 * salons' own payment webhooks are /webhooks/:provider/:tenantId).
 */
@Public()
@Controller("webhooks")
export class BillingWebhooksController {
  constructor(private readonly billing: BillingService) {}

  @Post("stripe")
  @HttpCode(200)
  stripe(@Req() req: FastifyRequest & { rawBody?: Buffer }, @Headers() headers: Record<string, string | string[] | undefined>) {
    return this.billing.webhook("stripe", req.rawBody, headers);
  }

  @Post("razorpay")
  @HttpCode(200)
  razorpay(@Req() req: FastifyRequest & { rawBody?: Buffer }, @Headers() headers: Record<string, string | string[] | undefined>) {
    return this.billing.webhook("razorpay", req.rawBody, headers);
  }
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const provider = z.object({ provider: z.enum(["stripe", "razorpay"]).default("stripe") });
const renewBody = provider.extend({ fail: z.boolean().default(false) });
const cardBody = provider.extend({ fails: z.boolean() });

/**
 * BILLING_MODE=fake: the provider's checkout page, played locally (as /dev/pay plays the salons' own), and test
 * controls for what only time does live (a period renews, a renewal fails, a retry succeeds). 404 in live mode and in
 * production. No sign-in (review item E, accepted): these routes exist only with BILLING_MODE=fake outside production.
 */
@Public()
@Controller("dev/billing")
export class DevBillingController {
  constructor(
    @Inject(ENV) private readonly env: Env,
    private readonly billing: BillingService,
  ) {}

  private stand(p: BillingProviderName) {
    const f = this.env.NODE_ENV === "production" ? null : this.billing.fakeFor(p);
    if (!f) throw new NotFoundException();
    return f;
  }

  private async find(id: string) {
    for (const p of ["stripe", "razorpay"] as const) {
      const f = this.stand(p);
      const c = await f.checkout(id);
      if (c && c.provider === p) return { f, c };
    }
    throw new NotFoundException({ code: "NOT_FOUND", message: "No such checkout" });
  }

  @Post("subscriptions/:id/renew")
  @HttpCode(200)
  async renew(@Param("id") id: string, @Body(new ZodPipe(renewBody)) b: { provider: BillingProviderName; fail: boolean }) {
    const s = await this.stand(b.provider).renew(id, b.fail);
    if (!s) throw new NotFoundException({ code: "NOT_FOUND", message: "No such subscription" });
    return s;
  }

  @Post("subscriptions/:id/pay")
  @HttpCode(200)
  async paySucceeds(@Param("id") id: string, @Body(new ZodPipe(provider)) b: { provider: BillingProviderName }) {
    const s = await this.stand(b.provider).paySucceeds(id);
    if (!s) throw new NotFoundException({ code: "NOT_FOUND", message: "No such subscription" });
    return s;
  }

  /** Test control: the card on file declines (an upgrade then isn't applied) or works again. */
  @Post("subscriptions/:id/card")
  @HttpCode(200)
  async card(@Param("id") id: string, @Body(new ZodPipe(cardBody)) b: { provider: BillingProviderName; fails: boolean }) {
    const s = await this.stand(b.provider).setCard(id, b.fails);
    if (!s) throw new NotFoundException({ code: "NOT_FOUND", message: "No such subscription" });
    return s;
  }

  /** The stand-in for Stripe's Customer Portal: the open invoice, paid with one click. */
  @Get("portal/:id")
  async portalPage(@Param("id") id: string, @Res() res: FastifyReply) {
    const f = this.stand("stripe");
    const p = await f.portalSession(id);
    if (!p) throw new NotFoundException({ code: "NOT_FOUND", message: "No such portal session" });
    const sub = p.subscriptionId ? await f.sub(p.subscriptionId) : null;
    const due = sub?.status === "past_due";
    const amount = sub ? new Intl.NumberFormat("en-US", { style: "currency", currency: sub.currency }).format((sub.openInvoice?.amount ?? sub.amount) / 100) : "";
    const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Test billing portal</title></head><body>
<main>
<p><strong>Test billing portal (stripe, no real money)</strong></p>
${due ? `<p id="due">Open invoice: ${esc(amount)}</p><p><a id="pay" href="/api/v1/dev/billing/portal/${esc(id)}/pay">Pay ${esc(amount)} with a new card</a></p>` : `<p id="nothing-due">Nothing to pay.</p>`}
<p><a id="back" href="${esc(p.returnUrl)}">Back</a></p>
</main></body></html>`;
    return res.type("text/html; charset=utf-8").send(html);
  }

  @Get("portal/:id/pay")
  async portalPay(@Param("id") id: string, @Res() res: FastifyReply) {
    const f = this.stand("stripe");
    const p = await f.portalSession(id);
    if (!p) throw new NotFoundException({ code: "NOT_FOUND", message: "No such portal session" });
    if (p.subscriptionId) await f.paySucceeds(p.subscriptionId);
    return res.status(303).redirect(p.returnUrl);
  }

  @Get(":id")
  async page(@Param("id") id: string, @Res() res: FastifyReply) {
    const { c } = await this.find(id);
    const amount = new Intl.NumberFormat("en-US", { style: "currency", currency: c.currency }).format(c.amount / 100);
    const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Test subscription checkout</title></head><body>
<main>
<p><strong>Test subscription checkout (${esc(c.provider)}, no real money)</strong></p>
<h1>${esc(amount)} / ${esc(c.interval)}</h1>
<p>${esc(c.planCode)}${c.quantity > 1 ? ` × ${c.quantity}` : ""}</p>
${
  c.state === "open"
    ? `<p><a id="pay" href="/api/v1/dev/billing/${esc(c.id)}/pay">Subscribe for ${esc(amount)}</a></p><p><a id="cancel" href="/api/v1/dev/billing/${esc(c.id)}/cancel">Cancel and go back</a></p>`
    : `<p id="closed">This checkout is already paid.</p>`
}
</main></body></html>`;
    return res.type("text/html; charset=utf-8").send(html);
  }

  @Get(":id/pay")
  async pay(@Param("id") id: string, @Res() res: FastifyReply) {
    const { f, c } = await this.find(id);
    if (c.state !== "open") return res.status(303).redirect(`/api/v1/dev/billing/${id}`);
    await f.completeCheckout(id);
    return res.status(303).redirect(c.successUrl);
  }

  @Get(":id/cancel")
  async cancel(@Param("id") id: string, @Res() res: FastifyReply) {
    const { c } = await this.find(id);
    return res.status(303).redirect(c.cancelUrl);
  }
}
