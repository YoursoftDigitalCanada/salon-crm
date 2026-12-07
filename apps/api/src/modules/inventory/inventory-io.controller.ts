import { BadRequestException, Controller, Get, HttpCode, Post, Query, Req, Res } from "@nestjs/common";
import { ZodPipe } from "@salon/server-kit";
import { type InventoryExportQuery, inventoryExportSchema, inventoryImportSchema } from "@salon/shared";
import type { FastifyReply, FastifyRequest } from "fastify";
import { Auth, type AuthContext, RequireModule, RequirePerm, type TenantAuth } from "../../common/auth-context";
import { readUpload } from "../clients/import.controller";
import { InventoryIoService } from "./inventory-io.service";

const send = (reply: FastifyReply, f: { name: string; type: string; body: Buffer }) =>
  reply
    .header("content-type", f.type)
    .header("content-disposition", `attachment; filename="${f.name}"`)
    .header("cache-control", "private, no-store")
    .header("x-content-type-options", "nosniff")
    .send(f.body);

/**
 * Inventory import and export (PLAN.md §2H, review log #38). Both hold cost prices and change or show the whole shelf,
 * so they need inventory.manage (owners and managers).
 */
@RequireModule("inventory")
@Controller("inventory")
export class InventoryIoController {
  constructor(private readonly io: InventoryIoService) {}

  /** multipart: file. What would be imported; nothing is saved. */
  @RequirePerm("inventory.manage")
  @Post("import/preview")
  @HttpCode(200)
  async preview(@Auth() a: AuthContext, @Req() req: FastifyRequest) {
    const { file } = await readUpload(req);
    return this.io.preview(a as TenantAuth, file);
  }

  /** multipart: file, and branchId (optional). Adds the new products; 200 with what happened to each row. */
  @RequirePerm("inventory.manage")
  @Post("import")
  @HttpCode(200)
  async import(@Auth() a: AuthContext, @Req() req: FastifyRequest) {
    const { file, fileName, fields } = await readUpload(req);
    const f = inventoryImportSchema.safeParse({ branchId: fields.branchId || undefined });
    if (!f.success) throw new BadRequestException({ code: "VALIDATION_ERROR", message: "Pick a branch", fields: { branchId: ["Pick a branch"] } });
    return this.io.import(a as TenantAuth, file, fileName, f.data.branchId);
  }

  @RequirePerm("inventory.manage")
  @Get("import/template")
  async template(@Res() reply: FastifyReply) {
    return send(reply, {
      name: "products-template.xlsx",
      type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      body: await this.io.template(),
    });
  }

  @RequirePerm("inventory.manage")
  @Get("export")
  async export(@Auth() a: AuthContext, @Query(new ZodPipe(inventoryExportSchema)) q: InventoryExportQuery, @Res() reply: FastifyReply) {
    return send(reply, await this.io.export(a as TenantAuth, q.format, q.branchId));
  }
}
