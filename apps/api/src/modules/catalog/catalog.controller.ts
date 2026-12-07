import { Body, Controller, Delete, Get, HttpCode, Param, ParseUUIDPipe, Patch, Post, Query } from "@nestjs/common";
import { ZodPipe } from "@salon/server-kit";
import {
  reorderSchema,
  type ResourceCreate,
  resourceCreateSchema,
  type ResourceUpdate,
  resourceUpdateSchema,
  type ServiceCategoryCreate,
  serviceCategoryCreateSchema,
  type ServiceCategoryUpdate,
  serviceCategoryUpdateSchema,
  type ServiceCreate,
  serviceCreateSchema,
  type ServiceUpdate,
  serviceUpdateSchema,
} from "@salon/shared";
import { z } from "zod";
import { Auth, type AuthContext, RequirePerm, type TenantAuth } from "../../common/auth-context";
import { CatalogService } from "./catalog.service";

const id = new ParseUUIDPipe();
const t = (a: AuthContext) => a as TenantAuth;
const serviceQuery = z.object({
  categoryId: z.string().uuid().optional(),
  active: z
    .enum(["true", "false"])
    .transform((v) => v === "true")
    .optional(),
});
const resourceQuery = z.object({ branchId: z.string().uuid().optional() });

/** PLAN.md §6 "Services". Reads are open to the whole salon; changes need settings.manage. */
@Controller()
export class CatalogController {
  constructor(private readonly catalog: CatalogService) {}

  @Get("service-categories")
  categories(@Auth() a: AuthContext) {
    return this.catalog.listCategories(t(a));
  }

  @RequirePerm("settings.manage")
  @Post("service-categories")
  createCategory(@Auth() a: AuthContext, @Body(new ZodPipe(serviceCategoryCreateSchema)) body: ServiceCategoryCreate) {
    return this.catalog.createCategory(t(a), body);
  }

  @RequirePerm("settings.manage")
  @Patch("service-categories/:id")
  updateCategory(@Auth() a: AuthContext, @Param("id", id) cid: string, @Body(new ZodPipe(serviceCategoryUpdateSchema)) body: ServiceCategoryUpdate) {
    return this.catalog.updateCategory(t(a), cid, body);
  }

  @RequirePerm("settings.manage")
  @Delete("service-categories/:id")
  @HttpCode(204)
  async removeCategory(@Auth() a: AuthContext, @Param("id", id) cid: string) {
    await this.catalog.removeCategory(t(a), cid);
  }

  @Get("services")
  services(@Auth() a: AuthContext, @Query(new ZodPipe(serviceQuery)) q: z.infer<typeof serviceQuery>) {
    return this.catalog.listServices(t(a), q);
  }

  // Before services/:id so "reorder" is never read as an id.
  @RequirePerm("settings.manage")
  @Patch("services/reorder")
  reorder(@Auth() a: AuthContext, @Body(new ZodPipe(reorderSchema)) body: z.infer<typeof reorderSchema>) {
    return this.catalog.reorderServices(t(a), body.ids);
  }

  @Get("services/:id")
  service(@Auth() a: AuthContext, @Param("id", id) sid: string) {
    return this.catalog.getService(t(a), sid);
  }

  @RequirePerm("settings.manage")
  @Post("services")
  createService(@Auth() a: AuthContext, @Body(new ZodPipe(serviceCreateSchema)) body: ServiceCreate) {
    return this.catalog.createService(t(a), body);
  }

  @RequirePerm("settings.manage")
  @Patch("services/:id")
  updateService(@Auth() a: AuthContext, @Param("id", id) sid: string, @Body(new ZodPipe(serviceUpdateSchema)) body: ServiceUpdate) {
    return this.catalog.updateService(t(a), sid, body);
  }

  @RequirePerm("settings.manage")
  @Delete("services/:id")
  @HttpCode(204)
  async removeService(@Auth() a: AuthContext, @Param("id", id) sid: string) {
    await this.catalog.removeService(t(a), sid);
  }

  @Get("resources")
  resources(@Auth() a: AuthContext, @Query(new ZodPipe(resourceQuery)) q: z.infer<typeof resourceQuery>) {
    return this.catalog.listResources(t(a), q);
  }

  @RequirePerm("settings.manage")
  @Post("resources")
  createResource(@Auth() a: AuthContext, @Body(new ZodPipe(resourceCreateSchema)) body: ResourceCreate) {
    return this.catalog.createResource(t(a), body);
  }

  @RequirePerm("settings.manage")
  @Patch("resources/:id")
  updateResource(@Auth() a: AuthContext, @Param("id", id) rid: string, @Body(new ZodPipe(resourceUpdateSchema)) body: ResourceUpdate) {
    return this.catalog.updateResource(t(a), rid, body);
  }

  @RequirePerm("settings.manage")
  @Delete("resources/:id")
  @HttpCode(204)
  async removeResource(@Auth() a: AuthContext, @Param("id", id) rid: string) {
    await this.catalog.removeResource(t(a), rid);
  }
}
