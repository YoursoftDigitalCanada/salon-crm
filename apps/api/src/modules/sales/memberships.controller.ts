import { Body, Controller, Delete, Get, HttpCode, Param, ParseUUIDPipe, Patch, Post, Query } from "@nestjs/common";
import { ZodPipe } from "@salon/server-kit";
import { type MembershipPlanCreate, membershipPlanCreateSchema, type MembershipPlanListQuery, membershipPlanListSchema, type MembershipPlanUpdate, membershipPlanUpdateSchema } from "@salon/shared";
import { Auth, type AuthContext, RequireModule, RequirePerm, type TenantAuth } from "../../common/auth-context";
import { MembershipsService } from "./memberships.service";

const id = new ParseUUIDPipe();

/**
 * Membership plans (PLAN.md §8 API "CRUD /membership-plans"). The front desk sees them to sell them (`pos.sell`);
 * owners and managers make and change them (`settings.manage`). A client's memberships need `clients.view`.
 */
@RequireModule("pos")
@Controller()
export class MembershipsController {
  constructor(private readonly memberships: MembershipsService) {}

  @RequirePerm("pos.sell")
  @Get("membership-plans")
  list(@Auth() a: AuthContext, @Query(new ZodPipe(membershipPlanListSchema)) q: MembershipPlanListQuery) {
    return this.memberships.list(a as TenantAuth, q);
  }

  @RequirePerm("pos.sell")
  @Get("membership-plans/:id")
  get(@Auth() a: AuthContext, @Param("id", id) planId: string) {
    return this.memberships.get(a as TenantAuth, planId);
  }

  @RequirePerm("settings.manage")
  @Post("membership-plans")
  create(@Auth() a: AuthContext, @Body(new ZodPipe(membershipPlanCreateSchema)) body: MembershipPlanCreate) {
    return this.memberships.create(a as TenantAuth, body);
  }

  @RequirePerm("settings.manage")
  @Patch("membership-plans/:id")
  update(@Auth() a: AuthContext, @Param("id", id) planId: string, @Body(new ZodPipe(membershipPlanUpdateSchema)) body: MembershipPlanUpdate) {
    return this.memberships.update(a as TenantAuth, planId, body);
  }

  @RequirePerm("settings.manage")
  @Delete("membership-plans/:id")
  @HttpCode(204)
  async remove(@Auth() a: AuthContext, @Param("id", id) planId: string) {
    await this.memberships.remove(a as TenantAuth, planId);
  }

  @RequirePerm("clients.view")
  @Get("clients/:id/memberships")
  clientMemberships(@Auth() a: AuthContext, @Param("id", id) clientId: string) {
    return this.memberships.clientMemberships(a as TenantAuth, clientId);
  }
}
