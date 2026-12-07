import { Body, Controller, Delete, Get, HttpCode, NotFoundException, Param, ParseUUIDPipe, Post, Put, Query } from "@nestjs/common";
import { ZodPipe } from "@salon/server-kit";
import { type MessageLogQuery, messageLogQuerySchema, type TemplateKind, templateKindSchema, type TemplateSave, templateSaveSchema } from "@salon/shared";
import { Auth, type AuthContext, RequireModule, RequirePerm, type TenantAuth } from "../../common/auth-context";
import { NotifyService } from "./notify.service";
import { isMessageEvent, TemplatesService } from "./templates.service";

const eventOf = (e: string) => {
  if (!isMessageEvent(e)) throw new NotFoundException({ code: "NOT_FOUND", message: "No such message" });
  return e;
};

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

/** Automations → Templates (PLAN.md §2I "templates per event/channel/locale", review log #42). */
@RequireModule("notifications")
@RequirePerm("workflows.manage")
@Controller("messaging/templates")
export class TemplatesController {
  constructor(private readonly templates: TemplatesService) {}

  @Get()
  list(@Auth() a: AuthContext, @Query(new ZodPipe(templateKindSchema)) k: TemplateKind) {
    return this.templates.list(a as TenantAuth, k);
  }

  @Put(":event")
  save(@Auth() a: AuthContext, @Param("event") e: string, @Body(new ZodPipe(templateSaveSchema)) d: TemplateSave) {
    return this.templates.save(a as TenantAuth, eventOf(e), d);
  }

  @Delete(":event")
  reset(@Auth() a: AuthContext, @Param("event") e: string, @Query(new ZodPipe(templateKindSchema)) k: TemplateKind) {
    return this.templates.reset(a as TenantAuth, eventOf(e), k);
  }

  @Post(":event/preview")
  @HttpCode(200)
  preview(@Auth() a: AuthContext, @Param("event") e: string, @Body(new ZodPipe(templateSaveSchema)) d: TemplateSave) {
    return this.templates.preview(a as TenantAuth, eventOf(e), d);
  }
}
