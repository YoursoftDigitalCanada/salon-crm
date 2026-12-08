import { Body, Controller, Delete, Get, HttpCode, Param, ParseUUIDPipe, Patch, Post, Query } from "@nestjs/common";
import { ZodPipe } from "@salon/server-kit";
import {
  type LeadCreate,
  leadCreateSchema,
  type LeadListQuery,
  leadListSchema,
  type LeadStageCreate,
  leadStageCreateSchema,
  leadStageDeleteSchema,
  type LeadStageMove,
  leadStageMoveSchema,
  type LeadStageUpdate,
  leadStageUpdateSchema,
  type LeadUpdate,
  leadUpdateSchema,
} from "@salon/shared";
import { Auth, type AuthContext, RequireModule, RequirePerm, type TenantAuth } from "../../common/auth-context";
import { LeadsService } from "./leads.service";

const id = new ParseUUIDPipe();

/**
 * Leads (PLAN.md §6 "CRUD /leads, PATCH /leads/:id/stage, POST /leads/:id/convert"). No leads permission exists yet
 * (to be confirmed): reading needs `clients.view`, changing `clients.edit`.
 */
@RequireModule("crm")
@RequirePerm("clients.view")
@Controller("leads")
export class LeadsController {
  constructor(private readonly leads: LeadsService) {}

  @Get()
  list(@Auth() a: AuthContext, @Query(new ZodPipe(leadListSchema)) q: LeadListQuery) {
    return this.leads.list(a as TenantAuth, q);
  }

  @Get(":id")
  get(@Auth() a: AuthContext, @Param("id", id) leadId: string) {
    return this.leads.get(a as TenantAuth, leadId);
  }

  @RequirePerm("clients.view", "clients.edit")
  @Post()
  create(@Auth() a: AuthContext, @Body(new ZodPipe(leadCreateSchema)) body: LeadCreate) {
    return this.leads.create(a as TenantAuth, body);
  }

  @RequirePerm("clients.view", "clients.edit")
  @Patch(":id")
  update(@Auth() a: AuthContext, @Param("id", id) leadId: string, @Body(new ZodPipe(leadUpdateSchema)) body: LeadUpdate) {
    return this.leads.update(a as TenantAuth, leadId, body);
  }

  @RequirePerm("clients.view", "clients.edit")
  @Patch(":id/stage")
  stage(@Auth() a: AuthContext, @Param("id", id) leadId: string, @Body(new ZodPipe(leadStageMoveSchema)) body: LeadStageMove) {
    return this.leads.moveStage(a as TenantAuth, leadId, body);
  }

  @RequirePerm("clients.view", "clients.edit")
  @Post(":id/convert")
  @HttpCode(200)
  convert(@Auth() a: AuthContext, @Param("id", id) leadId: string) {
    return this.leads.convert(a as TenantAuth, leadId);
  }

  @RequirePerm("clients.view", "clients.edit")
  @Delete(":id")
  @HttpCode(204)
  async remove(@Auth() a: AuthContext, @Param("id", id) leadId: string) {
    await this.leads.remove(a as TenantAuth, leadId);
  }
}

/** The pipeline's stages (PLAN.md §6 "CRUD /lead-stages"): everyone who sees leads reads them; managers change them. */
@RequireModule("crm")
@RequirePerm("clients.view")
@Controller("lead-stages")
export class LeadStagesController {
  constructor(private readonly leads: LeadsService) {}

  @Get()
  list(@Auth() a: AuthContext) {
    return this.leads.stages(a as TenantAuth);
  }

  @RequirePerm("settings.manage")
  @Post()
  create(@Auth() a: AuthContext, @Body(new ZodPipe(leadStageCreateSchema)) body: LeadStageCreate) {
    return this.leads.createStage(a as TenantAuth, body);
  }

  @RequirePerm("settings.manage")
  @Patch(":id")
  update(@Auth() a: AuthContext, @Param("id", id) stageId: string, @Body(new ZodPipe(leadStageUpdateSchema)) body: LeadStageUpdate) {
    return this.leads.updateStage(a as TenantAuth, stageId, body);
  }

  @RequirePerm("settings.manage")
  @Delete(":id")
  @HttpCode(204)
  async remove(@Auth() a: AuthContext, @Param("id", id) stageId: string, @Query(new ZodPipe(leadStageDeleteSchema)) q: { moveTo?: string }) {
    await this.leads.removeStage(a as TenantAuth, stageId, q.moveTo);
  }
}
