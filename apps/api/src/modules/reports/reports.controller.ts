import { Body, Controller, Get, Put, Query, Res } from "@nestjs/common";
import { ZodPipe } from "@salon/server-kit";
import {
  type ReportCommissionsQuery,
  reportCommissionsSchema,
  type ReportQuery,
  reportQuerySchema,
  type ReportZQuery,
  reportZSchema,
  type StaffTargetsInput,
  staffTargetsSchema,
} from "@salon/shared";
import type { FastifyReply } from "fastify";
import { Auth, type AuthContext, RequireModule, RequirePerm, type TenantAuth } from "../../common/auth-context";
import { respond } from "./export";
import { ReportsService } from "./reports.service";
import { ReportSheets } from "./sheets";
import { ReportLinksService } from "./links.service";

const t = (a: AuthContext) => a as TenantAuth;
const Q = new ZodPipe(reportQuerySchema);
const base = (kind: string, d: { from: string; to: string }) => ReportsService.fileBase(kind, d);

/**
 * Reports (PLAN.md §6 "GET /reports/{…} (+ ?format=csv|xlsx)", §7 "Reports (all / own commission)"): owners and
 * managers (`reports.all`); a stylist sees their own commission only (`reports.own`, checked by the commission report).
 * A report about a module that is switched off answers 403 MODULE_DISABLED, as every module's own routes do.
 * Dev B's /reports/dashboard, /reports/calls and /reports/whatsapp live in their own controllers.
 */
@Controller("reports")
export class ReportsController {
  constructor(
    private readonly reports: ReportsService,
    private readonly links: ReportLinksService,
  ) {}

  @RequireModule("pos")
  @RequirePerm("reports.all")
  @Get("revenue")
  async revenue(@Auth() a: AuthContext, @Query(Q) q: ReportQuery, @Res({ passthrough: true }) reply: FastifyReply) {
    const d = await this.reports.revenue(t(a), q);
    return respond(reply, q.format, d, base("revenue", d), ReportSheets.revenue);
  }

  @RequireModule("pos")
  @RequirePerm("reports.all")
  @Get("services")
  async services(@Auth() a: AuthContext, @Query(Q) q: ReportQuery, @Res({ passthrough: true }) reply: FastifyReply) {
    const d = await this.reports.services(t(a), q);
    return respond(reply, q.format, d, base("services", d), ReportSheets.services);
  }

  @RequireModule("pos")
  @RequirePerm("reports.all")
  @Get("products")
  async products(@Auth() a: AuthContext, @Query(Q) q: ReportQuery, @Res({ passthrough: true }) reply: FastifyReply) {
    const d = await this.reports.products(t(a), q);
    return respond(reply, q.format, d, base("products", d), ReportSheets.products);
  }

  @RequireModule("bookings")
  @RequirePerm("reports.all")
  @Get("staff")
  async staff(@Auth() a: AuthContext, @Query(Q) q: ReportQuery, @Res({ passthrough: true }) reply: FastifyReply) {
    const d = await this.reports.staff(t(a), q);
    return respond(reply, q.format, d, base("staff", d), ReportSheets.staff);
  }

  /** Stylists' monthly sales targets (a manager's call: reports and settings). */
  @RequireModule("bookings")
  @RequirePerm("reports.all", "settings.manage")
  @Put("staff/targets")
  targets(@Auth() a: AuthContext, @Body(new ZodPipe(staffTargetsSchema)) body: StaffTargetsInput) {
    return this.reports.setTargets(t(a), body);
  }

  @RequireModule("crm")
  @RequirePerm("reports.all")
  @Get("clients")
  async clients(@Auth() a: AuthContext, @Query(Q) q: ReportQuery, @Res({ passthrough: true }) reply: FastifyReply) {
    const d = await this.reports.clients(t(a), q);
    return respond(reply, q.format, d, base("clients", d), ReportSheets.clients);
  }

  @RequireModule("bookings")
  @RequirePerm("reports.all")
  @Get("retention")
  async retention(@Auth() a: AuthContext, @Query(Q) q: ReportQuery, @Res({ passthrough: true }) reply: FastifyReply) {
    const d = await this.reports.retention(t(a), q);
    return respond(reply, q.format, d, base("retention", d), ReportSheets.retention);
  }

  @RequireModule("bookings")
  @RequirePerm("reports.all")
  @Get("no-shows")
  async noShows(@Auth() a: AuthContext, @Query(Q) q: ReportQuery, @Res({ passthrough: true }) reply: FastifyReply) {
    const d = await this.reports.noShows(t(a), q);
    return respond(reply, q.format, d, base("no-shows", d), ReportSheets.noShows);
  }

  @RequireModule("crm")
  @RequirePerm("reports.all")
  @Get("leads")
  async leads(@Auth() a: AuthContext, @Query(Q) q: ReportQuery, @Res({ passthrough: true }) reply: FastifyReply) {
    const d = await this.reports.leads(t(a), q);
    return respond(reply, q.format, d, base("leads", d), ReportSheets.leads);
  }

  @RequireModule("notifications")
  @RequirePerm("reports.all")
  @Get("campaigns")
  async campaigns(@Auth() a: AuthContext, @Query(Q) q: ReportQuery, @Res({ passthrough: true }) reply: FastifyReply) {
    const d = await this.reports.campaigns(t(a), q);
    return respond(reply, q.format, d, base("campaigns", d), ReportSheets.campaigns);
  }

  /** Reviews have no module of their own (as GET /reviews): only the permission. */
  @RequirePerm("reports.all")
  @Get("csat")
  async csat(@Auth() a: AuthContext, @Query(Q) q: ReportQuery, @Res({ passthrough: true }) reply: FastifyReply) {
    const d = await this.reports.csat(t(a), q);
    return respond(reply, q.format, d, base("csat", d), ReportSheets.csat);
  }

  /** The commission report of a month (Phase 8's, unchanged): everyone's with reports.all, a stylist's own with reports.own. */
  @RequireModule("pos")
  @Get("commissions")
  async commissions(@Auth() a: AuthContext, @Query(new ZodPipe(reportCommissionsSchema)) q: ReportCommissionsQuery, @Res({ passthrough: true }) reply: FastifyReply) {
    const d = await this.links.commissions(t(a), q.period);
    return respond(reply, q.format, d, `commissions-${q.period}`, ReportSheets.commissions);
  }

  /** A register session's Z-report (Phase 8's, unchanged), or the sessions opened in the range. */
  @RequireModule("pos")
  @RequirePerm("reports.all")
  @Get("z-report")
  async zReport(@Auth() a: AuthContext, @Query(new ZodPipe(reportZSchema)) q: ReportZQuery, @Res({ passthrough: true }) reply: FastifyReply) {
    if (q.sessionId) {
      const s = await this.links.zReport(t(a), q.sessionId);
      return respond(reply, q.format, s, q.format === "json" ? "" : await this.links.zReportFileName(t(a), s), ReportSheets.zReport);
    }
    const d = await this.links.zReports(t(a), q);
    return respond(reply, q.format, d, base("z-reports", d), ReportSheets.zReports);
  }
}
