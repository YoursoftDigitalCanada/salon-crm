// Phase 15 (Dev B): GET /reports/dashboard (the home page) and /reports/dashboard/week (its calendar's arrows), GET /reports/calls and GET /reports/whatsapp (the
// Analytics page's calls and WhatsApp sections), each with ?format=csv|xlsx through the reports' one exporter
// (Dev A's reports/export.ts). PLAN.md §6 "Reports: GET /reports/{dashboard,…} (+ ?format=csv|xlsx)".
// Who may read them (PLAN.md §7):
// - the dashboard: every member of the salon; the service leaves out what they may not see (money only with
//   reports.all; their own appointments only with appointments.own…);
// - calls and WhatsApp: `reports.all` ("Reports (all / own commission)": owners and managers; staff's own reports are
//   their commission only). WhatsApp also needs the notifications module (the module WhatsApp messages, the Inbox,
//   templates and automations belong to: the routes that send them are behind it). Calls have no module of their own
//   (the Calls routes, Phase 13, have no module guard; ALL_MODULES has none for voice): the report answers for every
//   salon and says whether the AI receptionist is set up (`setup`).
import { Controller, Get, Query, Res } from "@nestjs/common";
import { ZodPipe } from "@salon/server-kit";
import type { FastifyReply } from "fastify";
import { Auth, type AuthContext, RequireModule, RequirePerm, type TenantAuth } from "../../common/auth-context";
import { respond } from "../reports/export";
import { CallReportService } from "./call-report.service";
import { type DashboardQuery, dashboardQuerySchema, DashboardService } from "./dashboard.service";
import { callSheets, dashboardSheets, waSheets } from "./insights.export";
import { type InsightsQuery, insightsQuerySchema } from "./range";
import { WaReportService } from "./wa-report.service";

const t = (a: AuthContext) => a as TenantAuth;
const dashboardQuery = dashboardQuerySchema.extend({ format: insightsQuerySchema.shape.format });

@Controller("reports")
export class InsightsController {
  constructor(
    private readonly dashboard: DashboardService,
    private readonly calls: CallReportService,
    private readonly wa: WaReportService,
  ) {}

  @Get("dashboard")
  async home(@Auth() a: AuthContext, @Query(new ZodPipe(dashboardQuery)) q: DashboardQuery & { format: InsightsQuery["format"] }, @Res({ passthrough: true }) reply: FastifyReply) {
    const data = await this.dashboard.view(t(a), q);
    return respond(reply, q.format, data, `dashboard-${data.today}`, dashboardSheets);
  }

  /** The week calendar's other weeks (its arrows): the same rules as the dashboard's calendar, nothing else read. */
  @Get("dashboard/week")
  week(@Auth() a: AuthContext, @Query(new ZodPipe(dashboardQuerySchema)) q: DashboardQuery) {
    return this.dashboard.weekView(t(a), q);
  }

  @RequirePerm("reports.all")
  @Get("calls")
  async callReport(@Auth() a: AuthContext, @Query(new ZodPipe(insightsQuerySchema)) q: InsightsQuery, @Res({ passthrough: true }) reply: FastifyReply) {
    const data = await this.calls.report(t(a), q);
    return respond(reply, q.format, data, `calls-${data.from}-${data.to}`, callSheets);
  }

  @RequireModule("notifications")
  @RequirePerm("reports.all")
  @Get("whatsapp")
  async waReport(@Auth() a: AuthContext, @Query(new ZodPipe(insightsQuerySchema)) q: InsightsQuery, @Res({ passthrough: true }) reply: FastifyReply) {
    const data = await this.wa.report(t(a), q);
    return respond(reply, q.format, data, `whatsapp-${data.from}-${data.to}`, waSheets);
  }
}
