import { Body, Controller, Delete, Get, HttpCode, Param, ParseUUIDPipe, Patch, Post, Query } from "@nestjs/common";
import { ZodPipe } from "@salon/server-kit";
import { type PackageCreate, packageCreateSchema, type PackageListQuery, packageListSchema, type PackageUpdate, packageUpdateSchema } from "@salon/shared";
import { Auth, type AuthContext, RequireModule, RequirePerm, type TenantAuth } from "../../common/auth-context";
import { PackagesService } from "./packages.service";

const id = new ParseUUIDPipe();

/**
 * Packages of prepaid sessions (PLAN.md §8 API "CRUD /packages"). The front desk sees them to sell them (`pos.sell`);
 * owners and managers make and change them (`settings.manage`). A client's packages need `clients.view`.
 */
@RequireModule("pos")
@Controller()
export class PackagesController {
  constructor(private readonly packages: PackagesService) {}

  @RequirePerm("pos.sell")
  @Get("packages")
  list(@Auth() a: AuthContext, @Query(new ZodPipe(packageListSchema)) q: PackageListQuery) {
    return this.packages.list(a as TenantAuth, q);
  }

  @RequirePerm("pos.sell")
  @Get("packages/:id")
  get(@Auth() a: AuthContext, @Param("id", id) packageId: string) {
    return this.packages.get(a as TenantAuth, packageId);
  }

  @RequirePerm("settings.manage")
  @Post("packages")
  create(@Auth() a: AuthContext, @Body(new ZodPipe(packageCreateSchema)) body: PackageCreate) {
    return this.packages.create(a as TenantAuth, body);
  }

  @RequirePerm("settings.manage")
  @Patch("packages/:id")
  update(@Auth() a: AuthContext, @Param("id", id) packageId: string, @Body(new ZodPipe(packageUpdateSchema)) body: PackageUpdate) {
    return this.packages.update(a as TenantAuth, packageId, body);
  }

  @RequirePerm("settings.manage")
  @Delete("packages/:id")
  @HttpCode(204)
  async remove(@Auth() a: AuthContext, @Param("id", id) packageId: string) {
    await this.packages.remove(a as TenantAuth, packageId);
  }

  @RequirePerm("clients.view")
  @Get("clients/:id/packages")
  clientPackages(@Auth() a: AuthContext, @Param("id", id) clientId: string) {
    return this.packages.clientPackages(a as TenantAuth, clientId);
  }
}
