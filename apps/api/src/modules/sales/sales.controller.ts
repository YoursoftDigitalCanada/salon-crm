import { Body, Controller, Get, Headers, HttpCode, Param, ParseUUIDPipe, Post, Query } from "@nestjs/common";
import { ZodPipe } from "@salon/server-kit";
import {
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
  type SaleVoidInput,
  saleVoidSchema,
} from "@salon/shared";
import { Auth, type AuthContext, RequireModule, RequirePerm, type TenantAuth } from "../../common/auth-context";
import { IdempotencyService } from "../../common/idempotency.service";
import { SalesService } from "./sales.service";

const id = new ParseUUIDPipe();

/** POS sales (PLAN.md §8 API "POS"). Selling needs `pos.sell` and the salon's POS module switched on. */
@RequireModule("pos")
@RequirePerm("pos.sell")
@Controller("sales")
export class SalesController {
  constructor(
    private readonly sales: SalesService,
    private readonly idem: IdempotencyService,
  ) {}

  /** Ring up a sale; an Idempotency-Key makes a double tap or a retry give the same sale, not two. */
  @Post()
  create(@Auth() a: AuthContext, @Body(new ZodPipe(saleCreateSchema)) body: SaleCreate, @Headers("idempotency-key") key?: string) {
    const t = a as TenantAuth;
    return this.idem.run({ tenantId: t.tenantId, userId: t.userId, route: "sales.create" }, key, body, () => this.sales.create(t, body));
  }

  /** The money of a cart, for the POS screen; nothing is saved. */
  @Post("quote")
  @HttpCode(200)
  quote(@Auth() a: AuthContext, @Body(new ZodPipe(saleQuoteSchema)) body: SaleQuoteInput) {
    return this.sales.quote(a as TenantAuth, body);
  }

  @Get()
  list(@Auth() a: AuthContext, @Query(new ZodPipe(saleListSchema)) q: SaleListQuery) {
    return this.sales.list(a as TenantAuth, q);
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
    return this.idem.run({ tenantId: t.tenantId, userId: t.userId, route: `sales.pay:${saleId}` }, key, body, () => this.sales.addPayments(t, saleId, body.payments));
  }

  /** Give money back: everything left, or some lines (owners and managers). */
  @Post(":id/refund")
  @HttpCode(200)
  @RequirePerm("pos.refund")
  refund(@Auth() a: AuthContext, @Param("id", id) saleId: string, @Body(new ZodPipe(saleRefundSchema)) body: SaleRefundInput, @Headers("idempotency-key") key?: string) {
    const t = a as TenantAuth;
    return this.idem.run({ tenantId: t.tenantId, userId: t.userId, route: `sales.refund:${saleId}` }, key, body, () => this.sales.refund(t, saleId, body));
  }

  /** Cancel a sale rung up by mistake (owners and managers). */
  @Post(":id/void")
  @HttpCode(200)
  @RequirePerm("pos.void")
  void(@Auth() a: AuthContext, @Param("id", id) saleId: string, @Body(new ZodPipe(saleVoidSchema)) body: SaleVoidInput) {
    return this.sales.void(a as TenantAuth, saleId, body.reason);
  }
}
