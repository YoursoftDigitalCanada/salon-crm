// Settings → Channels → Phone calls (Phase 18A): the salon's own Twilio account for AI phone calls. Owners and whoever
// manages settings, as the other channels; changes are audited without the keys, and never by an impersonating admin.
import { Body, Controller, Delete, Get, HttpCode, Post, Put } from "@nestjs/common";
import { ZodPipe } from "@salon/server-kit";
import { type VoiceConnectInput, type VoiceTestCall, voiceConnectSchema, voiceTestCallSchema } from "@salon/shared";
import { Auth, type AuthContext, RequirePerm, type TenantAuth } from "../../common/auth-context";
import { BruteForceService, type Limit } from "../../common/brute-force.service";
import { NoImpersonation } from "../../common/impersonation";
import { VoiceAccountService } from "./voice-account.service";

/** The owner's test call: 3 per 10 minutes per salon (each rings a phone and costs the salon a Twilio call). */
export const TEST_CALL_LIMIT: Limit = { max: 3, windowS: 10 * 60 };

@RequirePerm("settings.manage")
@Controller("channels/voice")
export class VoiceAccountController {
  constructor(
    private readonly voice: VoiceAccountService,
    private readonly bf: BruteForceService,
  ) {}

  @Get()
  state(@Auth() a: AuthContext) {
    return this.voice.state(a as TenantAuth);
  }

  @NoImpersonation()
  @Put()
  connect(@Auth() a: AuthContext, @Body(new ZodPipe(voiceConnectSchema)) d: VoiceConnectInput) {
    return this.voice.connect(a as TenantAuth, d);
  }

  @NoImpersonation()
  @Delete()
  disconnect(@Auth() a: AuthContext) {
    return this.voice.disconnect(a as TenantAuth);
  }

  /** The AI receptionist rings this phone from one of the salon's own numbers, through the salon's own account. */
  @NoImpersonation()
  @Post("test-call")
  @HttpCode(202)
  testCall(@Auth() a: AuthContext, @Body(new ZodPipe(voiceTestCallSchema)) d: VoiceTestCall) {
    const t = a as TenantAuth;
    return this.voice.testCall(t, d, () => this.bf.consume("voice-test-call", t.tenantId, TEST_CALL_LIMIT));
  }
}
