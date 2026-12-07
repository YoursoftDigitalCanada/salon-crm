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
  type CategoryInput,
  categorySchema,
  type MovementListQuery,
  movementListSchema,
  type ProductCreate,
  productCreateSchema,
  type ProductListQuery,
  productListSchema,
  type ProductUpdate,
  productUpdateSchema,
  type StockMovementInput,
  stockMovementSchema,
} from "@salon/shared";
import {
  Auth,
  type AuthContext,
  RequireModule,
  RequirePerm,
  type TenantAuth,
} from "../../common/auth-context";
import { InventoryService } from "./inventory.service";

const id = new ParseUUIDPipe();

/**
 * Inventory (PLAN.md §8 API "Inventory"). Under /inventory: `/products` is the till's lookup (pos.sell) since Phase 8.
 * The front desk sees products and stock (`inventory.view`); owners and managers change them (`inventory.manage`).
 */
@RequireModule("inventory")
@Controller("inventory")
export class InventoryController {
  constructor(private readonly inventory: InventoryService) {}

  @RequirePerm("inventory.view")
  @Get("products")
  list(@Auth() a: AuthContext, @Query(new ZodPipe(productListSchema)) q: ProductListQuery) {
    return this.inventory.list(a as TenantAuth, q);
  }

  @RequirePerm("inventory.view")
  @Get("products/:id")
  get(@Auth() a: AuthContext, @Param("id", id) productId: string) {
    return this.inventory.get(a as TenantAuth, productId);
  }

  @RequirePerm("inventory.view")
  @Get("products/:id/movements")
  movements(
    @Auth() a: AuthContext,
    @Param("id", id) productId: string,
    @Query(new ZodPipe(movementListSchema)) q: MovementListQuery,
  ) {
    return this.inventory.movements(a as TenantAuth, productId, q);
  }

  @RequirePerm("inventory.manage")
  @Post("products")
  create(@Auth() a: AuthContext, @Body(new ZodPipe(productCreateSchema)) body: ProductCreate) {
    return this.inventory.create(a as TenantAuth, body);
  }

  @RequirePerm("inventory.manage")
  @Patch("products/:id")
  update(
    @Auth() a: AuthContext,
    @Param("id", id) productId: string,
    @Body(new ZodPipe(productUpdateSchema)) body: ProductUpdate,
  ) {
    return this.inventory.update(a as TenantAuth, productId, body);
  }

  @RequirePerm("inventory.manage")
  @Delete("products/:id")
  @HttpCode(204)
  async remove(@Auth() a: AuthContext, @Param("id", id) productId: string) {
    await this.inventory.remove(a as TenantAuth, productId);
  }

  @RequirePerm("inventory.manage")
  @Post("movements")
  move(@Auth() a: AuthContext, @Body(new ZodPipe(stockMovementSchema)) body: StockMovementInput) {
    return this.inventory.move(a as TenantAuth, body);
  }

  @RequirePerm("inventory.view")
  @Get("categories")
  categories(@Auth() a: AuthContext) {
    return this.inventory.categories(a as TenantAuth);
  }

  @RequirePerm("inventory.manage")
  @Post("categories")
  createCategory(@Auth() a: AuthContext, @Body(new ZodPipe(categorySchema)) body: CategoryInput) {
    return this.inventory.createCategory(a as TenantAuth, body);
  }

  @RequirePerm("inventory.manage")
  @Patch("categories/:id")
  updateCategory(
    @Auth() a: AuthContext,
    @Param("id", id) categoryId: string,
    @Body(new ZodPipe(categorySchema)) body: CategoryInput,
  ) {
    return this.inventory.updateCategory(a as TenantAuth, categoryId, body);
  }

  @RequirePerm("inventory.manage")
  @Delete("categories/:id")
  @HttpCode(204)
  async removeCategory(@Auth() a: AuthContext, @Param("id", id) categoryId: string) {
    await this.inventory.removeCategory(a as TenantAuth, categoryId);
  }
}
