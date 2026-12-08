import { Body, Controller, Delete, Get, HttpCode, Inject, NotFoundException, Param, ParseUUIDPipe, Patch, Post, Put, Query, Res } from "@nestjs/common";
import { Public, ZodPipe } from "@salon/server-kit";
import type { FastifyReply } from "fastify";
import {
  type ConversationStart,
  conversationStartSchema,
  type ConversationUpdate,
  conversationUpdateSchema,
  type InboxListQuery,
  inboxListQuerySchema,
  type InboxMessagesQuery,
  inboxMessagesQuerySchema,
  type InboxReply,
  inboxReplySchema,
  type QuickReplySave,
  quickReplySaveSchema,
  type CampaignAudienceQuery,
  campaignAudienceQuerySchema,
  type CampaignRecipientsQuery,
  campaignRecipientsQuerySchema,
  type CampaignSave,
  campaignSaveSchema,
  type CampaignSend,
  campaignSendSchema,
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
import { CampaignsService, PIXEL } from "./campaigns.service";
import { InboxService } from "./inbox.service";
import { NotifyService } from "./notify.service";
import { isMessageEvent, TemplatesService } from "./templates.service";
import { WorkflowsService } from "./workflows.service";
import { z } from "zod";
import type { Env } from "../../env";
import { ENV } from "../../infra/infra.module";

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

/** Automations → Campaigns (PLAN.md §2I "Marketing campaigns", review log #47). */
@RequireModule("notifications")
@RequirePerm("campaigns.manage")
@Controller("campaigns")
export class CampaignsController {
  constructor(private readonly campaigns: CampaignsService) {}

  @Get()
  list(@Auth() a: AuthContext) {
    return this.campaigns.list(a as TenantAuth);
  }

  /** Before the :id routes: "audience" isn't an id. */
  @Get("audience")
  audience(@Auth() a: AuthContext, @Query(new ZodPipe(campaignAudienceQuerySchema)) q: CampaignAudienceQuery) {
    return this.campaigns.audience(a as TenantAuth, q);
  }

  @Post()
  create(@Auth() a: AuthContext, @Body(new ZodPipe(campaignSaveSchema)) d: CampaignSave) {
    return this.campaigns.create(a as TenantAuth, d);
  }

  @Get(":id")
  get(@Auth() a: AuthContext, @Param("id", new ParseUUIDPipe()) id: string) {
    return this.campaigns.get(a as TenantAuth, id);
  }

  @Put(":id")
  update(@Auth() a: AuthContext, @Param("id", new ParseUUIDPipe()) id: string, @Body(new ZodPipe(campaignSaveSchema)) d: CampaignSave) {
    return this.campaigns.update(a as TenantAuth, id, d);
  }

  @Delete(":id")
  remove(@Auth() a: AuthContext, @Param("id", new ParseUUIDPipe()) id: string) {
    return this.campaigns.remove(a as TenantAuth, id);
  }

  @Post(":id/send")
  @HttpCode(200)
  send(@Auth() a: AuthContext, @Param("id", new ParseUUIDPipe()) id: string, @Body(new ZodPipe(campaignSendSchema)) d: CampaignSend) {
    return this.campaigns.send(a as TenantAuth, id, d);
  }

  /** A WhatsApp campaign's message to Meta for review, as its own marketing template (review log #70). */
  @Post(":id/whatsapp")
  @HttpCode(200)
  submitWhatsApp(@Auth() a: AuthContext, @Param("id", new ParseUUIDPipe()) id: string) {
    return this.campaigns.submitWhatsApp(a as TenantAuth, id);
  }

  /** An AI call campaign that went out: its calls not yet dialled are cancelled; the campaign stays (Phase 13 review). */
  @Post(":id/stop")
  @HttpCode(200)
  stop(@Auth() a: AuthContext, @Param("id", new ParseUUIDPipe()) id: string) {
    return this.campaigns.stop(a as TenantAuth, id);
  }

  @Post(":id/unschedule")
  @HttpCode(200)
  unschedule(@Auth() a: AuthContext, @Param("id", new ParseUUIDPipe()) id: string) {
    return this.campaigns.unschedule(a as TenantAuth, id);
  }

  @Get(":id/recipients")
  recipients(@Auth() a: AuthContext, @Param("id", new ParseUUIDPipe()) id: string, @Query(new ZodPipe(campaignRecipientsQuerySchema)) q: CampaignRecipientsQuery) {
    return this.campaigns.recipients(a as TenantAuth, id, q);
  }
}

/** A campaign message's open pixel and booking link (review log #47): no sign-in; the token names one recipient. */
@Public()
@Controller("public/campaigns")
export class CampaignTrackingController {
  constructor(private readonly campaigns: CampaignsService) {}

  @Get(":token/open.gif")
  async open(@Param("token") token: string, @Res() reply: FastifyReply) {
    await this.campaigns.track(token, "open");
    return reply
      .header("content-type", "image/gif")
      .header("cache-control", "no-store, max-age=0")
      .header("cross-origin-resource-policy", "cross-origin")
      .header("referrer-policy", "no-referrer")
      .send(PIXEL);
  }

  @Get(":token/click")
  async click(@Param("token") token: string, @Res() reply: FastifyReply) {
    const to = await this.campaigns.track(token, "click");
    return reply.header("cache-control", "no-store").header("referrer-policy", "no-referrer").redirect(to, 302);
  }
}

/** The Inbox (PLAN.md §2J, review log #49): everyone with `inbox.use`. */
@RequireModule("notifications")
@RequirePerm("inbox.use")
@Controller("inbox")
export class InboxController {
  constructor(private readonly inbox: InboxService) {}

  @Get()
  list(@Auth() a: AuthContext, @Query(new ZodPipe(inboxListQuerySchema)) q: InboxListQuery) {
    return this.inbox.list(a as TenantAuth, q);
  }

  @Post()
  start(@Auth() a: AuthContext, @Body(new ZodPipe(conversationStartSchema)) d: ConversationStart) {
    return this.inbox.start(a as TenantAuth, d);
  }

  /* Before the :id routes: "quick-replies" isn't an id. */
  @Get("team")
  team(@Auth() a: AuthContext) {
    return this.inbox.team(a as TenantAuth);
  }

  @Get("quick-replies")
  quick(@Auth() a: AuthContext) {
    return this.inbox.listQuick(a as TenantAuth);
  }

  @Post("quick-replies")
  addQuick(@Auth() a: AuthContext, @Body(new ZodPipe(quickReplySaveSchema)) d: QuickReplySave) {
    return this.inbox.saveQuick(a as TenantAuth, null, d);
  }

  @Put("quick-replies/:qid")
  editQuick(@Auth() a: AuthContext, @Param("qid", new ParseUUIDPipe()) qid: string, @Body(new ZodPipe(quickReplySaveSchema)) d: QuickReplySave) {
    return this.inbox.saveQuick(a as TenantAuth, qid, d);
  }

  @Delete("quick-replies/:qid")
  removeQuick(@Auth() a: AuthContext, @Param("qid", new ParseUUIDPipe()) qid: string) {
    return this.inbox.removeQuick(a as TenantAuth, qid);
  }

  @Get(":id")
  get(@Auth() a: AuthContext, @Param("id", new ParseUUIDPipe()) id: string) {
    return this.inbox.get(a as TenantAuth, id);
  }

  @Patch(":id")
  update(@Auth() a: AuthContext, @Param("id", new ParseUUIDPipe()) id: string, @Body(new ZodPipe(conversationUpdateSchema)) d: ConversationUpdate) {
    return this.inbox.update(a as TenantAuth, id, d);
  }

  @Get(":id/messages")
  messages(@Auth() a: AuthContext, @Param("id", new ParseUUIDPipe()) id: string, @Query(new ZodPipe(inboxMessagesQuerySchema)) q: InboxMessagesQuery) {
    return this.inbox.messages(a as TenantAuth, id, q);
  }

  @Post(":id/messages")
  reply(@Auth() a: AuthContext, @Param("id", new ParseUUIDPipe()) id: string, @Body(new ZodPipe(inboxReplySchema)) d: InboxReply) {
    return this.inbox.reply(a as TenantAuth, id, d.body);
  }
}

/**
 * Outside production only: run the daily workflow scan now, or as at a given time (birthdays, lapses and rebooking
 * reminders start from 09:00 in each salon's time zone), so a browser test needn't wait for the 15-minute schedule.
 */
@Public()
@Controller("dev/workflows")
export class DevWorkflowsController {
  constructor(
    @Inject(ENV) private readonly env: Env,
    private readonly wf: WorkflowsService,
  ) {}

  @Post("daily")
  @HttpCode(200)
  daily(@Body(new ZodPipe(z.object({ at: z.string().datetime({ offset: true }).optional() }))) d: { at?: string }) {
    if (this.env.NODE_ENV === "production") throw new NotFoundException();
    return this.wf.daily(d.at ? Date.parse(d.at) : Date.now());
  }
}
