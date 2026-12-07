import { Body, Controller, Get, HttpCode, Post, Query } from "@nestjs/common";
import { ZodPipe } from "@salon/server-kit";
import { type CommissionListQuery, commissionListSchema, type CommissionPayoutInput, commissionPayoutSchema, type CommissionReportQuery, commissionReportSchema } from "@salon/shared";
import { Auth, type AuthContext, RequireModule, RequirePerm, type TenantAuth } from "../../common/auth-context";
import { CommissionsService } from "./commissions.service";

/**
 * Staff commissions (PLAN.md §8 API "GET /reports/…commissions", §7 "Reports (all / own commission)"). Reading checks
 * `reports.all` or `reports.own` in the service (either one will do); paying out is for owners and managers.
 */
@RequireModule("pos")
@Controller("commissions")
export class CommissionsController {
  constructor(private readonly commissions: CommissionsService) {}

  @Get("report")
  report(@Auth() a: AuthContext, @Query(new ZodPipe(commissionReportSchema)) q: CommissionReportQuery) {
    return this.commissions.report(a as TenantAuth, q);
  }

  @Get()
  list(@Auth() a: AuthContext, @Query(new ZodPipe(commissionListSchema)) q: CommissionListQuery) {
    return this.commissions.list(a as TenantAuth, q);
  }

  @RequirePerm("reports.all", "settings.manage")
  @Post("payout")
  @HttpCode(200)
  payout(@Auth() a: AuthContext, @Body(new ZodPipe(commissionPayoutSchema)) body: CommissionPayoutInput) {
    return this.commissions.payout(a as TenantAuth, body);
  }
}
