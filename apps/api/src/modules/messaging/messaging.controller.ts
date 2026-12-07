import { Controller, Get, HttpCode, Param, ParseUUIDPipe, Post, Query } from "@nestjs/common";
import { ZodPipe } from "@salon/server-kit";
import { type MessageLogQuery, messageLogQuerySchema } from "@salon/shared";
import { Auth, type AuthContext, RequireModule, RequirePerm, type TenantAuth } from "../../common/auth-context";
import { NotifyService } from "./notify.service";

/** Automations → Message log (PLAN.md §2I "Notification log with status + retry"). */
@RequireModule("notifications")
@Controller("messaging/log")
export class MessagingController {
  constructor(private readonly notify: NotifyService) {}

  @RequirePerm("workflows.manage")
  @Get()
  list(@Auth() a: AuthContext, @Query(new ZodPipe(messageLogQuerySchema)) q: MessageLogQuery) {
    return this.notify.list(a as TenantAuth, q);
  }

  @RequirePerm("workflows.manage")
  @Post(":id/retry")
  @HttpCode(200)
  retry(@Auth() a: AuthContext, @Param("id", new ParseUUIDPipe()) id: string) {
    return this.notify.retry(a as TenantAuth, id);
  }
}
