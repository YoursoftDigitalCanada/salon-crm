import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Res,
} from "@nestjs/common";
import { Public, ZodPipe } from "@salon/server-kit";
import {
  type PayLinkCreate,
  payLinkCreateSchema,
  type SaleCreate,
  saleCreateSchema,
  type SaleListQuery,
  saleListSchema,
  type SalePaymentsInput,
  salePaymentsSchema,
  type SaleQuoteInput,
  saleQuoteSchema,
  type SaleRefundInput,
  saleRefundSchema,
  type SaleSendInput,
  saleSendSchema,
  type SaleSyncInput,
  saleSyncSchema,
  type SaleVoidInput,
  saleVoidSchema,
} from "@salon/shared";
import {
  Auth,
  type AuthContext,
  RequireModule,
  RequirePerm,
  type TenantAuth,
} from "../../common/auth-context";
import type { FastifyReply } from "fastify";
import { z } from "zod";
import { IdempotencyService } from "../../common/idempotency.service";
import { PayLinksService } from "../payments/pay-links.service";
import { ReceiptService } from "./receipt.service";
import { SalesService } from "./sales.service";

const id = new ParseUUIDPipe();

function pdfReply(reply: FastifyReply, r: { name: string; pdf: Buffer }) {
  return reply
    .header("content-type", "application/pdf")
    .header("content-disposition", `inline; filename="${r.name}"`)
    .header("cache-control", "private, no-store")
    .header("x-content-type-options", "nosniff")
    .send(r.pdf);
}

/** POS sales (PLAN.md §8 API "POS"). Selling needs `pos.sell` and the salon's POS module switched on. */
@RequireModule("pos")
@RequirePerm("pos.sell")
@Controller("sales")
export class SalesController {
  constructor(
    private readonly sales: SalesService,
    private readonly idem: IdempotencyService,
    private readonly receipts: ReceiptService,
    private readonly payLinks: PayLinksService,
  ) {}

  /** Ring up a sale; an Idempotency-Key makes a double tap or a retry give the same sale, not two. */
  @Post()
  create(
    @Auth() a: AuthContext,
    @Body(new ZodPipe(saleCreateSchema)) body: SaleCreate,
    @Headers("idempotency-key") key?: string,
  ) {
    const t = a as TenantAuth;
    return this.idem.run(
      { tenantId: t.tenantId, userId: t.userId, route: "sales.create" },
      key,
      body,
      () => this.sales.create(t, body),
    );
  }

  /** The money of a cart, for the POS screen; nothing is saved. */
  @Post("quote")
  @HttpCode(200)
  quote(@Auth() a: AuthContext, @Body(new ZodPipe(saleQuoteSchema)) body: SaleQuoteInput) {
    return this.sales.quote(a as TenantAuth, body);
  }

  /** What an offline till keeps on the device to sell services and products while the internet is down. */
  @Get("price-book")
  priceBook(@Auth() a: AuthContext) {
    return this.sales.priceBook(a as TenantAuth);
  }

  /** The sales an offline till rang up: each made once, however often it is sent (the till's own id). */
  @Post("sync")
  @HttpCode(200)
  sync(@Auth() a: AuthContext, @Body(new ZodPipe(saleSyncSchema)) body: SaleSyncInput) {
    return this.sales.sync(a as TenantAuth, body);
  }

  @Get()
  list(@Auth() a: AuthContext, @Query(new ZodPipe(saleListSchema)) q: SaleListQuery) {
    return this.sales.list(a as TenantAuth, q);
  }

  /** The receipt on an 80 mm roll: printed by the till, saved, or attached to an email. */
  @Get(":id/receipt.pdf")
  async receipt(
    @Auth() a: AuthContext,
    @Param("id", id) saleId: string,
    @Res() reply: FastifyReply,
  ) {
    const r = await this.receipts.file(a as TenantAuth, saleId);
    return pdfReply(reply, r);
  }

  /** Send the receipt to the client: email (PDF attached), text message, or WhatsApp (a link for the till to open). */
  @Post(":id/send")
  @HttpCode(200)
  send(
    @Auth() a: AuthContext,
    @Param("id", id) saleId: string,
    @Body(new ZodPipe(saleSendSchema)) body: SaleSendInput,
  ) {
    return this.receipts.send(a as TenantAuth, saleId, body);
  }

  /** "Pay balance": a link to the salon's own online checkout for what's left, sent to the client when asked (review log #61). */
  @Post(":id/pay-link")
  createPayLink(@Auth() a: AuthContext, @Param("id", id) saleId: string, @Body(new ZodPipe(payLinkCreateSchema)) body: PayLinkCreate) {
    return this.payLinks.create(a as TenantAuth, saleId, body);
  }

  @Get(":id/pay-links")
  payLinksOf(@Auth() a: AuthContext, @Param("id", id) saleId: string) {
    return this.payLinks.list(a as TenantAuth, saleId);
  }

  @Get(":id")
  get(@Auth() a: AuthContext, @Param("id", id) saleId: string) {
    return this.sales.get(a as TenantAuth, saleId);
  }

  @Post(":id/payments")
  @HttpCode(200)
  pay(
    @Auth() a: AuthContext,
    @Param("id", id) saleId: string,
    @Body(new ZodPipe(salePaymentsSchema)) body: SalePaymentsInput,
    @Headers("idempotency-key") key?: string,
  ) {
    const t = a as TenantAuth;
    return this.idem.run(
      { tenantId: t.tenantId, userId: t.userId, route: `sales.pay:${saleId}` },
      key,
      body,
      () => this.sales.addPayments(t, saleId, body.payments),
    );
  }

  /** Give money back: everything left, or some lines (owners and managers). */
  @Post(":id/refund")
  @HttpCode(200)
  @RequirePerm("pos.refund")
  refund(
    @Auth() a: AuthContext,
    @Param("id", id) saleId: string,
    @Body(new ZodPipe(saleRefundSchema)) body: SaleRefundInput,
    @Headers("idempotency-key") key?: string,
  ) {
    const t = a as TenantAuth;
    return this.idem.run(
      { tenantId: t.tenantId, userId: t.userId, route: `sales.refund:${saleId}` },
      key,
      body,
      () => this.sales.refund(t, saleId, body),
    );
  }

  /** Cancel a sale rung up by mistake (owners and managers). */
  @Post(":id/void")
  @HttpCode(200)
  @RequirePerm("pos.void")
  void(
    @Auth() a: AuthContext,
    @Param("id", id) saleId: string,
    @Body(new ZodPipe(saleVoidSchema)) body: SaleVoidInput,
  ) {
    return this.sales.void(a as TenantAuth, saleId, body.reason);
  }
}

const receiptKey = z.object({ key: z.string().min(1).max(100) });

/** The receipt link sent by text message or WhatsApp: no sign-in, the key in the link opens this one receipt. */
@Public()
@Controller("public")
export class PublicReceiptController {
  constructor(private readonly receipts: ReceiptService) {}

  @Get(":slug/receipts/:file")
  async receipt(
    @Param("slug") slug: string,
    @Param("file") file: string,
    @Query(new ZodPipe(receiptKey)) q: { key: string },
    @Res() reply: FastifyReply,
  ) {
    const r = await this.receipts.publicFile(slug, file.replace(/\.pdf$/i, ""), q.key);
    return pdfReply(reply, r);
  }
}
