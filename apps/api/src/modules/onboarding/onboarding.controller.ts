import { Body, Controller, Get, Patch } from "@nestjs/common";
import { ZodPipe } from "@salon/server-kit";
import { type OnboardingPatch, onboardingPatchSchema } from "@salon/shared";
import { Auth, type AuthContext, RequirePerm, type TenantAuth } from "../../common/auth-context";
import { OnboardingService } from "./onboarding.service";

@Controller("onboarding")
export class OnboardingController {
  constructor(private readonly onboarding: OnboardingService) {}

  @RequirePerm("settings.manage")
  @Get()
  state(@Auth() a: AuthContext) {
    return this.onboarding.state(a as TenantAuth);
  }

  @RequirePerm("settings.manage")
  @Patch()
  patch(@Auth() a: AuthContext, @Body(new ZodPipe(onboardingPatchSchema)) body: OnboardingPatch) {
    return this.onboarding.patch(a as TenantAuth, body);
  }
}
