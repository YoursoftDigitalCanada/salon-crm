// Phase 13: queueing calls for the AI to place (no routes of its own; the "Call with AI" route is the calls module's).
import { Module } from "@nestjs/common";
import { OutboundService } from "./outbound.service";

@Module({ providers: [OutboundService], exports: [OutboundService] })
export class OutboundModule {}
