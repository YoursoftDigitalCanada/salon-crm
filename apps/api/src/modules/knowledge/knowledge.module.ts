// The knowledge base the AI searches, kept in step with the CRM (PLAN.md review log #74 step 5): the sync and search
// (knowledge.service.ts), the queue and the interceptor that keep it in step (knowledge-sync.ts) and
// POST /kb/sync-from-crm. KnowledgeService is exported for the call tools (ai/voice-tools.service.ts).
import { Module } from "@nestjs/common";
import { APP_INTERCEPTOR } from "@nestjs/core";
import { AuditService } from "../../common/audit.service";
import { KnowledgeController } from "./knowledge.controller";
import { KnowledgeService } from "./knowledge.service";
import { KnowledgeSyncInterceptor, KnowledgeSyncQueue } from "./knowledge-sync";

@Module({
  controllers: [KnowledgeController],
  providers: [KnowledgeService, KnowledgeSyncQueue, AuditService, { provide: APP_INTERCEPTOR, useClass: KnowledgeSyncInterceptor }],
  exports: [KnowledgeService, KnowledgeSyncQueue],
})
export class KnowledgeModule {}
