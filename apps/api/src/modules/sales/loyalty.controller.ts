import { Body, Controller, Get, Param, ParseUUIDPipe, Post, Put } from "@nestjs/common";
import { ZodPipe } from "@salon/server-kit";
import { type LoyaltyAdjustInput, loyaltyAdjustSchema, type LoyaltySettings, loyaltySettingsSchema } from "@salon/shared";
import { Auth, type AuthContext, RequireModule, RequirePerm, type TenantAuth } from "../../common/auth-context";
import { LoyaltyService } from "./loyalty.service";

const id = new ParseUUIDPipe();

/**
 * Loyalty points (PLAN.md §2G "Loyalty points"). Anyone in the salon reads the settings (the till shows what points
 * are worth); owners and managers change them and adjust a client's points by hand. A client's history needs
 * `clients.view`.
 */
@RequireModule("pos")
@Controller()
export class LoyaltyController {
  constructor(private readonly loyalty: LoyaltyService) {}

  @Get("loyalty-settings")
  settings(@Auth() a: AuthContext) {
    return this.loyalty.settings(a as TenantAuth);
  }

  @RequirePerm("settings.manage")
  @Put("loyalty-settings")
  save(@Auth() a: AuthContext, @Body(new ZodPipe(loyaltySettingsSchema)) body: LoyaltySettings) {
    return this.loyalty.save(a as TenantAuth, body);
  }

  @RequirePerm("clients.view")
  @Get("clients/:id/loyalty")
  history(@Auth() a: AuthContext, @Param("id", id) clientId: string) {
    return this.loyalty.history(a as TenantAuth, clientId);
  }

  @RequirePerm("settings.manage")
  @Post("clients/:id/loyalty")
  adjust(@Auth() a: AuthContext, @Body(new ZodPipe(loyaltyAdjustSchema)) body: LoyaltyAdjustInput, @Param("id", id) clientId: string) {
    return this.loyalty.adjust(a as TenantAuth, clientId, body);
  }
}
