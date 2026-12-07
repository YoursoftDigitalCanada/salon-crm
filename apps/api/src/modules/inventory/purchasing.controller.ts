import {
  Body,
  Controller,
  Delete,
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
  type PoListQuery,
  poListSchema,
  type PoReceiveInput,
  poReceiveSchema,
  type PurchaseOrderInput,
  purchaseOrderSchema,
  type PurchaseOrderUpdate,
  purchaseOrderUpdateSchema,
  type SupplierInput,
  supplierSchema,
  type SupplierUpdate,
  supplierUpdateSchema,
} from "@salon/shared";
import {
  Auth,
  type AuthContext,
  RequireModule,
  RequirePerm,
  type TenantAuth,
} from "../../common/auth-context";
import { PurchasingService } from "./purchasing.service";

const id = new ParseUUIDPipe();

/**
 * Suppliers and purchase orders (PLAN.md §8 API "Inventory": CRUD `/suppliers` `/purchase-orders` (+ `/receive`)),
 * under /inventory like the rest of it. The front desk sees suppliers and orders (`inventory.view`); owners and
 * managers order and receive them (`inventory.manage`, like any stock change).
 */
@RequireModule("inventory")
@Controller("inventory")
export class PurchasingController {
  constructor(private readonly purchasing: PurchasingService) {}

  @RequirePerm("inventory.view")
  @Get("suppliers")
  suppliers(@Auth() a: AuthContext) {
    return this.purchasing.suppliers(a as TenantAuth);
  }

  @RequirePerm("inventory.manage")
  @Post("suppliers")
  createSupplier(@Auth() a: AuthContext, @Body(new ZodPipe(supplierSchema)) d: SupplierInput) {
    return this.purchasing.createSupplier(a as TenantAuth, d);
  }

  @RequirePerm("inventory.manage")
  @Patch("suppliers/:id")
  updateSupplier(
    @Auth() a: AuthContext,
    @Param("id", id) supplierId: string,
    @Body(new ZodPipe(supplierUpdateSchema)) d: SupplierUpdate,
  ) {
    return this.purchasing.updateSupplier(a as TenantAuth, supplierId, d);
  }

  @RequirePerm("inventory.manage")
  @Delete("suppliers/:id")
  @HttpCode(204)
  async removeSupplier(@Auth() a: AuthContext, @Param("id", id) supplierId: string) {
    await this.purchasing.removeSupplier(a as TenantAuth, supplierId);
  }

  @RequirePerm("inventory.view")
  @Get("purchase-orders")
  orders(@Auth() a: AuthContext, @Query(new ZodPipe(poListSchema)) q: PoListQuery) {
    return this.purchasing.orders(a as TenantAuth, q);
  }

  @RequirePerm("inventory.view")
  @Get("purchase-orders/:id")
  get(@Auth() a: AuthContext, @Param("id", id) poId: string) {
    return this.purchasing.get(a as TenantAuth, poId);
  }

  @RequirePerm("inventory.manage")
  @Post("purchase-orders")
  create(@Auth() a: AuthContext, @Body(new ZodPipe(purchaseOrderSchema)) d: PurchaseOrderInput) {
    return this.purchasing.create(a as TenantAuth, d);
  }

  @RequirePerm("inventory.manage")
  @Patch("purchase-orders/:id")
  update(
    @Auth() a: AuthContext,
    @Param("id", id) poId: string,
    @Body(new ZodPipe(purchaseOrderUpdateSchema)) d: PurchaseOrderUpdate,
  ) {
    return this.purchasing.update(a as TenantAuth, poId, d);
  }

  @RequirePerm("inventory.manage")
  @Post("purchase-orders/:id/order")
  @HttpCode(200)
  place(@Auth() a: AuthContext, @Param("id", id) poId: string) {
    return this.purchasing.place(a as TenantAuth, poId);
  }

  @RequirePerm("inventory.manage")
  @Post("purchase-orders/:id/receive")
  @HttpCode(200)
  receive(
    @Auth() a: AuthContext,
    @Param("id", id) poId: string,
    @Body(new ZodPipe(poReceiveSchema)) d: PoReceiveInput,
  ) {
    return this.purchasing.receive(a as TenantAuth, poId, d);
  }

  @RequirePerm("inventory.manage")
  @Post("purchase-orders/:id/cancel")
  @HttpCode(200)
  cancel(@Auth() a: AuthContext, @Param("id", id) poId: string) {
    return this.purchasing.cancel(a as TenantAuth, poId);
  }

  @RequirePerm("inventory.manage")
  @Delete("purchase-orders/:id")
  @HttpCode(204)
  async remove(@Auth() a: AuthContext, @Param("id", id) poId: string) {
    await this.purchasing.remove(a as TenantAuth, poId);
  }
}
