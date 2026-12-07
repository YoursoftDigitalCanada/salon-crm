import { Body, Controller, Delete, Get, HttpCode, Param, ParseUUIDPipe, Patch, Post, Put, Query } from "@nestjs/common";
import { ZodPipe } from "@salon/server-kit";
import {
  instantSchema,
  type StaffCreate,
  staffCreateSchema,
  type StaffServicesInput,
  staffServicesSchema,
  type StaffShiftsInput,
  staffShiftsSchema,
  type StaffUpdate,
  staffUpdateSchema,
  type TimeOffCreate,
  timeOffCreateSchema,
  type TimeOffUpdate,
  timeOffUpdateSchema,
} from "@salon/shared";
import { z } from "zod";
import { Auth, type AuthContext, RequirePerm, type TenantAuth } from "../../common/auth-context";
import { StaffService } from "./staff.service";

const id = new ParseUUIDPipe();
const t = (a: AuthContext) => a as TenantAuth;
const listQuery = z.object({
  branchId: z.string().uuid().optional(),
  active: z
    .enum(["true", "false"])
    .transform((v) => v === "true")
    .optional(),
});
const timeOffQuery = z.object({ from: instantSchema.optional() });

/** PLAN.md §6 "Staff". The whole salon reads the team (calendar, POS); changes need settings.manage. */
@Controller("staff")
export class StaffController {
  constructor(private readonly staff: StaffService) {}

  @Get()
  list(@Auth() a: AuthContext, @Query(new ZodPipe(listQuery)) q: z.infer<typeof listQuery>) {
    return this.staff.list(t(a), q);
  }

  @Get(":id")
  get(@Auth() a: AuthContext, @Param("id", id) sid: string) {
    return this.staff.get(t(a), sid);
  }

  @RequirePerm("settings.manage")
  @Post()
  create(@Auth() a: AuthContext, @Body(new ZodPipe(staffCreateSchema)) body: StaffCreate) {
    return this.staff.create(t(a), body);
  }

  @RequirePerm("settings.manage")
  @Patch(":id")
  update(@Auth() a: AuthContext, @Param("id", id) sid: string, @Body(new ZodPipe(staffUpdateSchema)) body: StaffUpdate) {
    return this.staff.update(t(a), sid, body);
  }

  @RequirePerm("settings.manage")
  @Delete(":id")
  @HttpCode(204)
  async remove(@Auth() a: AuthContext, @Param("id", id) sid: string) {
    await this.staff.remove(t(a), sid);
  }

  @RequirePerm("settings.manage")
  @Put(":id/shifts")
  shifts(@Auth() a: AuthContext, @Param("id", id) sid: string, @Body(new ZodPipe(staffShiftsSchema)) body: StaffShiftsInput) {
    return this.staff.setShifts(t(a), sid, body);
  }

  @RequirePerm("settings.manage")
  @Put(":id/services")
  services(@Auth() a: AuthContext, @Param("id", id) sid: string, @Body(new ZodPipe(staffServicesSchema)) body: StaffServicesInput) {
    return this.staff.setServices(t(a), sid, body);
  }

  @Get(":id/time-off")
  timeOff(@Auth() a: AuthContext, @Param("id", id) sid: string, @Query(new ZodPipe(timeOffQuery)) q: z.infer<typeof timeOffQuery>) {
    return this.staff.listTimeOff(t(a), sid, q);
  }

  @RequirePerm("settings.manage")
  @Post(":id/time-off")
  addTimeOff(@Auth() a: AuthContext, @Param("id", id) sid: string, @Body(new ZodPipe(timeOffCreateSchema)) body: TimeOffCreate) {
    return this.staff.addTimeOff(t(a), sid, body);
  }

  @RequirePerm("settings.manage")
  @Patch(":id/time-off/:offId")
  updateTimeOff(@Auth() a: AuthContext, @Param("id", id) sid: string, @Param("offId", id) offId: string, @Body(new ZodPipe(timeOffUpdateSchema)) body: TimeOffUpdate) {
    return this.staff.updateTimeOff(t(a), sid, offId, body);
  }

  @RequirePerm("settings.manage")
  @Delete(":id/time-off/:offId")
  @HttpCode(204)
  async removeTimeOff(@Auth() a: AuthContext, @Param("id", id) sid: string, @Param("offId", id) offId: string) {
    await this.staff.removeTimeOff(t(a), sid, offId);
  }
}
