import { Body, Controller, Delete, Get, Param, ParseUUIDPipe, Post } from "@nestjs/common";
import { ZodPipe } from "@salon/server-kit";
import { type HouseholdMemberCreate, householdMemberCreateSchema } from "@salon/shared";
import { Auth, type AuthContext, RequirePerm, type TenantAuth } from "../../common/auth-context";
import { HouseholdService } from "./household.service";

const id = new ParseUUIDPipe();
const t = (a: AuthContext) => a as TenantAuth;

/** A client's household: family members on one phone number (Phase 17, acceptance #24). */
@Controller("clients/:id/household")
export class HouseholdController {
  constructor(private readonly households: HouseholdService) {}

  @Get()
  get(@Auth() a: AuthContext, @Param("id", id) cid: string) {
    return this.households.get(t(a), cid);
  }

  @RequirePerm("clients.edit")
  @Post()
  add(@Auth() a: AuthContext, @Param("id", id) cid: string, @Body(new ZodPipe(householdMemberCreateSchema)) body: HouseholdMemberCreate) {
    return this.households.add(t(a), cid, body);
  }

  @RequirePerm("clients.edit")
  @Delete(":memberId")
  unlink(@Auth() a: AuthContext, @Param("id", id) cid: string, @Param("memberId", id) memberId: string) {
    return this.households.unlink(t(a), cid, memberId);
  }
}
