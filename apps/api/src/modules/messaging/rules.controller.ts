import { Body, Controller, Get, Put } from "@nestjs/common";
import { ZodPipe } from "@salon/server-kit";
import { type MessagingRules, messagingRulesSchema } from "@salon/shared";
import { Auth, type AuthContext, RequireModule, RequirePerm, type TenantAuth } from "../../common/auth-context";
import { MessagingRulesService } from "./rules.service";

/**
 * Settings → Messaging rules (Phase 18F): the main switch for automated client messages, the SMS hours and limits, and
 * the channels by day. Anyone in the salon reads them (the dashboard and Inbox show a banner when the switch is off);
 * owners and managers change them (settings.manage), audited.
 */
@RequireModule("notifications")
@Controller("messaging/rules")
export class MessagingRulesController {
  constructor(private readonly rules: MessagingRulesService) {}

  @Get()
  get(@Auth() a: AuthContext) {
    return this.rules.get(a as TenantAuth);
  }

  @RequirePerm("settings.manage")
  @Put()
  save(@Auth() a: AuthContext, @Body(new ZodPipe(messagingRulesSchema)) body: MessagingRules) {
    return this.rules.save(a as TenantAuth, body);
  }
}
