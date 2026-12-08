import { Controller, Get, Query } from "@nestjs/common";
import { ZodPipe } from "@salon/server-kit";
import { type ActivityQuery, activityQuerySchema } from "@salon/shared";
import { Auth, type AuthContext, RequirePerm, type TenantAuth } from "../../common/auth-context";
import { ActivityService } from "./activity.service";

/** GET /activity (PLAN.md §6). Not in the §7 matrix: owners and managers (`settings.manage`), to be confirmed. */
@RequirePerm("settings.manage")
@Controller("activity")
export class ActivityController {
  constructor(private readonly activity: ActivityService) {}

  @Get()
  list(@Auth() a: AuthContext, @Query(new ZodPipe(activityQuerySchema)) q: ActivityQuery) {
    return this.activity.list(a as TenantAuth, q);
  }
}
