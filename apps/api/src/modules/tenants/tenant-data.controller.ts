import { Body, Controller, Delete, Get, HttpCode, Param, ParseUUIDPipe, Post, Res } from "@nestjs/common";
import { type TenantDelete, tenantDeleteSchema, type TenantExport, tenantExportSchema } from "@salon/shared";
import { ZodPipe } from "@salon/server-kit";
import type { FastifyReply } from "fastify";
import { Auth, type AuthContext, BillingAccess, RequirePerm, type TenantAuth, UserOnly } from "../../common/auth-context";
import { NoImpersonation } from "../../common/impersonation";
import { TenantDataService } from "./tenant-data.service";

const id = new ParseUUIDPipe();

/**
 * Phase 17 (Dev B): the salon's own data (PLAN.md §L "Data export (GDPR/DPDP): full tenant export; account deletion").
 * §7 lists `GET /tenant/export`; the archive is built by a job, so it is a POST that answers 202, as the client export.
 * Owners only (tenant.delete is owner-only), never while impersonating, and also while billing has the salon read-only
 * or suspended: a salon can always take its data out or close.
 */
@Controller()
export class TenantDataController {
  constructor(private readonly data: TenantDataService) {}

  @RequirePerm("tenant.delete")
  @NoImpersonation()
  @BillingAccess()
  @Post("tenant/export")
  @HttpCode(202)
  start(@Auth() a: AuthContext, @Body(new ZodPipe(tenantExportSchema)) d: TenantExport) {
    // Review item 6: the owner proves it is them again (password or emailed code, plus 2FA when on).
    return this.data.startExport(a as TenantAuth, d);
  }

  /** Review item 6: a 6-digit code by email, for owners who sign in with Google only (10 minutes, 5 tries). */
  @RequirePerm("tenant.delete")
  @NoImpersonation()
  @BillingAccess()
  @Post("tenant/reauth-code")
  @HttpCode(200)
  reauthCode(@Auth() a: AuthContext) {
    return this.data.sendReauthCode(a as TenantAuth);
  }

  @RequirePerm("tenant.delete")
  @NoImpersonation()
  @BillingAccess()
  @Get("tenant/exports")
  list(@Auth() a: AuthContext) {
    return this.data.listExports(a as TenantAuth);
  }

  @RequirePerm("tenant.delete")
  @NoImpersonation()
  @BillingAccess()
  @Get("tenant/exports/:id")
  get(@Auth() a: AuthContext, @Param("id", id) eid: string) {
    return this.data.getExport(a as TenantAuth, eid);
  }

  @RequirePerm("tenant.delete")
  @NoImpersonation()
  @BillingAccess()
  @Get("tenant/exports/:id/download")
  async download(@Auth() a: AuthContext, @Param("id", id) eid: string, @Res() reply: FastifyReply) {
    const f = await this.data.downloadExport(a as TenantAuth, eid);
    return reply
      .header("content-type", "application/zip")
      .header("content-disposition", `attachment; filename="${f.name}"`)
      .header("cache-control", "private, no-store")
      .header("x-content-type-options", "nosniff")
      .send(f.body);
  }

  /** Delete the salon: hidden at once, erased for good after TENANT_PURGE_DAYS unless the owner restores it. */
  @RequirePerm("tenant.delete")
  @NoImpersonation()
  @BillingAccess()
  @Delete("tenant")
  @HttpCode(200)
  remove(@Auth() a: AuthContext, @Body(new ZodPipe(tenantDeleteSchema)) d: TenantDelete) {
    return this.data.deleteTenant(a as TenantAuth, d);
  }

  /** Review item 7: the salons this person deleted and can still restore (the dashboard's "Deleted salons"). */
  @UserOnly()
  @NoImpersonation()
  @Get("me/deleted-tenants")
  deleted(@Auth() a: AuthContext) {
    return this.data.listDeleted(a);
  }

  /** The owner takes a deletion back during the grace period (the salon can't be opened meanwhile, so no salon is needed). */
  @UserOnly()
  @NoImpersonation()
  @Post("me/tenants/:id/restore")
  @HttpCode(200)
  restore(@Auth() a: AuthContext, @Param("id", id) tid: string) {
    return this.data.restoreTenant(a, tid);
  }
}
