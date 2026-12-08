import { Body, Controller, Get, HttpCode, Param, ParseUUIDPipe, Post, Res } from "@nestjs/common";
import { type ClientExport, clientExportSchema } from "@salon/shared";
import { ZodPipe } from "@salon/server-kit";
import type { FastifyReply } from "fastify";
import { Auth, type AuthContext, RequirePerm, type TenantAuth } from "../../common/auth-context";
import { NoImpersonation } from "../../common/impersonation";
import { ClientExportService } from "./export.service";

const id = new ParseUUIDPipe();

/**
 * Client export (PLAN.md §7 lists `GET /clients/export`; it starts a job, so it is a POST like the import). Needs both
 * clients.view and clients.export: an export holds every client, so someone limited to their own clients never gets one.
 */
@Controller("clients")
export class ClientExportController {
  constructor(private readonly exports: ClientExportService) {}

  @RequirePerm("clients.view", "clients.export")
  @NoImpersonation()
  @Post("export")
  @HttpCode(202)
  start(@Auth() a: AuthContext, @Body(new ZodPipe(clientExportSchema)) d: ClientExport) {
    return this.exports.start(a as TenantAuth, d);
  }

  @RequirePerm("clients.view", "clients.export")
  @Get("exports")
  list(@Auth() a: AuthContext) {
    return this.exports.list(a as TenantAuth);
  }

  @RequirePerm("clients.view", "clients.export")
  @Get("exports/:id")
  get(@Auth() a: AuthContext, @Param("id", id) eid: string) {
    return this.exports.get(a as TenantAuth, eid);
  }

  @RequirePerm("clients.view", "clients.export")
  @Get("exports/:id/download")
  async download(@Auth() a: AuthContext, @Param("id", id) eid: string, @Res() reply: FastifyReply) {
    const f = await this.exports.download(a as TenantAuth, eid);
    return reply
      .header("content-type", f.type)
      .header("content-disposition", `attachment; filename="${f.name}"`)
      .header("cache-control", "private, no-store")
      .header("x-content-type-options", "nosniff")
      .send(f.body);
  }
}
