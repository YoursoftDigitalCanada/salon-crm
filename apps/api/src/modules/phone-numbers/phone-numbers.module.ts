// The salon's phone numbers (Phase 13): list, and how each is answered. Phase 18A: the salon's own Twilio account for
// calls (Settings → Channels → Phone calls) and the numbers it adds from it.
import { Module } from "@nestjs/common";
import { AuditService } from "../../common/audit.service";
import { BruteForceService } from "../../common/brute-force.service";
import { PhoneNumbersController } from "./phone-numbers.controller";
import { VoiceAccountController } from "./voice-account.controller";
import { VoiceAccountService } from "./voice-account.service";

@Module({
  controllers: [PhoneNumbersController, VoiceAccountController],
  providers: [AuditService, BruteForceService, VoiceAccountService],
})
export class PhoneNumbersModule {}
