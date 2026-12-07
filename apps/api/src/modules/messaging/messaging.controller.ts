import { Body, Controller, Delete, Get, HttpCode, NotFoundException, Param, ParseUUIDPipe, Patch, Post, Put, Query } from "@nestjs/common";
import { ZodPipe } from "@salon/server-kit";
import {
  type MessageLogQuery,
  messageLogQuerySchema,
  type TemplateKind,
  templateKindSchema,
  type TemplateSave,
  templateSaveSchema,
  workflowActiveSchema,
  type WorkflowRunsQuery,
  workflowRunsQuerySchema,
  type WorkflowSave,
  workflowSaveSchema,
} from "@salon/shared";
import { Auth, type AuthContext, RequireModule, RequirePerm, type TenantAuth } from "../../common/auth-context";
import { NotifyService } from "./notify.service";
import { isMessageEvent, TemplatesService } from "./templates.service";
import { WorkflowsService } from "./workflows.service";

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

/** Automations → Workflows (PLAN.md §2I "Workflow builder", review log #45). */
@RequireModule("notifications")
@RequirePerm("workflows.manage")
@Controller("workflows")
export class WorkflowsController {
  constructor(private readonly workflows: WorkflowsService) {}

  @Get()
  list(@Auth() a: AuthContext) {
    return this.workflows.list(a as TenantAuth);
  }

  @Post()
  create(@Auth() a: AuthContext, @Body(new ZodPipe(workflowSaveSchema)) d: WorkflowSave) {
    return this.workflows.create(a as TenantAuth, d);
  }

  @Put(":id")
  update(@Auth() a: AuthContext, @Param("id", new ParseUUIDPipe()) id: string, @Body(new ZodPipe(workflowSaveSchema)) d: WorkflowSave) {
    return this.workflows.update(a as TenantAuth, id, d);
  }

  @Patch(":id/active")
  setActive(@Auth() a: AuthContext, @Param("id", new ParseUUIDPipe()) id: string, @Body(new ZodPipe(workflowActiveSchema)) d: { isActive: boolean }) {
    return this.workflows.setActive(a as TenantAuth, id, d.isActive);
  }

  @Delete(":id")
  remove(@Auth() a: AuthContext, @Param("id", new ParseUUIDPipe()) id: string) {
    return this.workflows.remove(a as TenantAuth, id);
  }

  @Get(":id/runs")
  runs(@Auth() a: AuthContext, @Param("id", new ParseUUIDPipe()) id: string, @Query(new ZodPipe(workflowRunsQuerySchema)) q: WorkflowRunsQuery) {
    return this.workflows.runs(a as TenantAuth, id, q);
  }
}
