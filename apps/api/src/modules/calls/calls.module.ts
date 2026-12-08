// Calls (Phase 13): the Calls page, a client's Calls tab and the "Call with AI" button's queue route.
import { Module } from "@nestjs/common";
import { AuditService } from "../../common/audit.service";
import { CallsController } from "./calls.controller";
import { CallsService } from "./calls.service";

@Module({
  controllers: [CallsController],
  providers: [CallsService, AuditService],
  exports: [CallsService],
})
export class CallsModule {}
