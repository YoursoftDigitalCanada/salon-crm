// The salon's phone numbers (Phase 13): list, and how each is answered.
import { Module } from "@nestjs/common";
import { AuditService } from "../../common/audit.service";
import { PhoneNumbersController } from "./phone-numbers.controller";

@Module({
  controllers: [PhoneNumbersController],
  providers: [AuditService],
})
export class PhoneNumbersModule {}
