import { Body, Controller, Delete, Get, HttpCode, Param, ParseUUIDPipe, Patch, Post, Query } from "@nestjs/common";
import { ZodPipe } from "@salon/server-kit";
import { type CouponCreate, couponCreateSchema, type CouponListQuery, couponListSchema, type CouponUpdate, couponUpdateSchema } from "@salon/shared";
import { Auth, type AuthContext, RequireModule, RequirePerm, type TenantAuth } from "../../common/auth-context";
import { CouponsService } from "./coupons.service";

const id = new ParseUUIDPipe();

/**
 * Coupons (PLAN.md §8 API "CRUD /coupons"). The front desk sees them (`pos.sell`, to tell a client what's on); owners
 * and managers make and change them (`settings.manage`).
 */
@RequireModule("pos")
@RequirePerm("pos.sell")
@Controller("coupons")
export class CouponsController {
  constructor(private readonly coupons: CouponsService) {}

  @Get()
  list(@Auth() a: AuthContext, @Query(new ZodPipe(couponListSchema)) q: CouponListQuery) {
    return this.coupons.list(a as TenantAuth, q);
  }

  @Get(":id")
  get(@Auth() a: AuthContext, @Param("id", id) couponId: string) {
    return this.coupons.get(a as TenantAuth, couponId);
  }

  @RequirePerm("settings.manage")
  @Post()
  create(@Auth() a: AuthContext, @Body(new ZodPipe(couponCreateSchema)) body: CouponCreate) {
    return this.coupons.create(a as TenantAuth, body);
  }

  @RequirePerm("settings.manage")
  @Patch(":id")
  update(@Auth() a: AuthContext, @Param("id", id) couponId: string, @Body(new ZodPipe(couponUpdateSchema)) body: CouponUpdate) {
    return this.coupons.update(a as TenantAuth, couponId, body);
  }

  @RequirePerm("settings.manage")
  @Delete(":id")
  @HttpCode(204)
  async remove(@Auth() a: AuthContext, @Param("id", id) couponId: string) {
    await this.coupons.remove(a as TenantAuth, couponId);
  }
}
