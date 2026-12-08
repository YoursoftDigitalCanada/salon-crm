// Phase 16 (Dev B): the super-admin panel's API. Its services need the app's own (auth, audit, sessions, realtime),
// so they are registered in AppModule's lists, as the other phases' are, from the two arrays here.
import type { Provider, Type } from "@nestjs/common";
import { APP_INTERCEPTOR } from "@nestjs/core";
import { LiveImpersonations } from "../../common/impersonation";
import { AdminAuditService } from "./admin-audit.service";
import { AdminController, AnnouncementsController, ImpersonationController } from "./admin.controller";
import { AdminReadAuditInterceptor } from "./admin-read.interceptor";
import { PlatformAdminGuard } from "./admin.guard";
import { AnnouncementsService } from "./announcements.service";
import { AuditQueryService } from "./audit-query.service";
import { ImpersonationInterceptor } from "./impersonation.interceptor";
import { ImpersonationService } from "./impersonation.service";
import { MetricsService } from "./metrics.service";
import { PlatformDb } from "./platform-db";
import { AdminTenantsService } from "./tenants.service";
import { UsageService } from "./usage.service";

export const ADMIN_CONTROLLERS: Type<unknown>[] = [AdminController, AnnouncementsController, ImpersonationController];

export const ADMIN_PROVIDERS: Provider[] = [
  PlatformDb,
  LiveImpersonations,
  PlatformAdminGuard,
  AdminAuditService,
  AdminReadAuditInterceptor,
  AdminTenantsService,
  ImpersonationService,
  MetricsService,
  UsageService,
  AnnouncementsService,
  AuditQueryService,
  // Every impersonated request runs in the impersonation scope; its writes are audited with both people.
  { provide: APP_INTERCEPTOR, useClass: ImpersonationInterceptor },
];
