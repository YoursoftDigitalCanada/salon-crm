import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
} from "@nestjs/common";
import { ZodPipe } from "@salon/server-kit";
import {
  type StocktakeCount,
  stocktakeCountSchema,
  type StocktakeListQuery,
  stocktakeListSchema,
  type StocktakeStart,
  stocktakeStartSchema,
} from "@salon/shared";
import {
  Auth,
  type AuthContext,
  RequireModule,
  RequirePerm,
  type TenantAuth,
} from "../../common/auth-context";
import { StocktakeService } from "./stocktake.service";

const id = new ParseUUIDPipe();

/**
 * Stock counts (PLAN.md §8 API "Inventory": `/stocktakes`), under /inventory. The front desk sees them; owners and
 * managers start, count, complete and cancel them (`inventory.manage`, like any stock change).
 */
@RequireModule("inventory")
@Controller("inventory/stocktakes")
export class StocktakeController {
  constructor(private readonly stocktakes: StocktakeService) {}

  @RequirePerm("inventory.view")
  @Get()
  list(@Auth() a: AuthContext, @Query(new ZodPipe(stocktakeListSchema)) q: StocktakeListQuery) {
    return this.stocktakes.list(a as TenantAuth, q);
  }

  @RequirePerm("inventory.view")
  @Get(":id")
  get(@Auth() a: AuthContext, @Param("id", id) takeId: string) {
    return this.stocktakes.get(a as TenantAuth, takeId);
  }

  @RequirePerm("inventory.manage")
  @Post()
  start(@Auth() a: AuthContext, @Body(new ZodPipe(stocktakeStartSchema)) d: StocktakeStart) {
    return this.stocktakes.start(a as TenantAuth, d);
  }

  @RequirePerm("inventory.manage")
  @Patch(":id")
  count(
    @Auth() a: AuthContext,
    @Param("id", id) takeId: string,
    @Body(new ZodPipe(stocktakeCountSchema)) d: StocktakeCount,
  ) {
    return this.stocktakes.count(a as TenantAuth, takeId, d);
  }

  @RequirePerm("inventory.manage")
  @Post(":id/complete")
  @HttpCode(200)
  complete(@Auth() a: AuthContext, @Param("id", id) takeId: string) {
    return this.stocktakes.complete(a as TenantAuth, takeId);
  }

  @RequirePerm("inventory.manage")
  @Post(":id/cancel")
  @HttpCode(200)
  cancel(@Auth() a: AuthContext, @Param("id", id) takeId: string) {
    return this.stocktakes.cancel(a as TenantAuth, takeId);
  }
}
