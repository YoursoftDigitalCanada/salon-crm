// Phase 15 (Dev B): the home dashboard, call analytics and WhatsApp analytics (GET /reports/dashboard, /reports/calls,
// /reports/whatsapp). Dev A's reports module owns the other /reports routes, the exporter and the range rules.
import { Module } from "@nestjs/common";
import { CallReportService } from "./call-report.service";
import { DashboardService } from "./dashboard.service";
import { InsightsController } from "./insights.controller";
import { WaReportService } from "./wa-report.service";

@Module({
  controllers: [InsightsController],
  providers: [DashboardService, CallReportService, WaReportService],
})
export class InsightsModule {}
