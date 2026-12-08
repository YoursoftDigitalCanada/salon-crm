// The two Phase 8 reports under /reports (PLAN.md §6 "GET /reports/{…,commissions,z-report}"): their numbers are
// worked out by Phase 8's own services (CommissionsService.report, RegisterService.get), never again here.
import { Inject, Injectable, NotFoundException } from "@nestjs/common";
import { type PrismaClient, withTenant } from "@salon/db";
import { localDate } from "@salon/domain";
import type { ReportZQuery } from "@salon/shared";
import type { TenantAuth } from "../../common/auth-context";
import { PRISMA } from "../../infra/infra.module";
import { CommissionsService } from "../sales/commissions.service";
import { RegisterService } from "../sales/register.service";
import { resolveRange } from "./range";

/** At most this many register sessions in one list. */
export const Z_LIST_MAX = 200;

@Injectable()
export class ReportLinksService {
  constructor(
    @Inject(PRISMA) private readonly prisma: PrismaClient,
    private readonly commissionsService: CommissionsService,
    private readonly register: RegisterService,
  ) {}

  /** GET /reports/commissions?period: the month's commission report (reports.all: everyone; reports.own: oneself). */
  commissions(a: TenantAuth, period: string) {
    return this.commissionsService.report(a, { period });
  }

  /** GET /reports/z-report?sessionId: the session with its Z-report (kept as it was at closing, or so far while open). */
  zReport(a: TenantAuth, sessionId: string) {
    return this.register.get(a, sessionId);
  }

  /** A Z-report file's name: the day the session opened in the salon's time zone (not UTC), then its id's start. */
  async zReportFileName(a: TenantAuth, s: { id: string; openedAt: string }) {
    const t = await withTenant(this.prisma, a.tenantId, (tx) => tx.tenant.findUniqueOrThrow({ where: { id: a.tenantId }, select: { timezone: true } }), { userId: a.userId });
    return `z-report-${localDate(Date.parse(s.openedAt), t.timezone)}-${s.id.slice(0, 8)}`;
  }

  /** GET /reports/z-report?from&to&branchId: the register sessions opened in the range, newest first, each with its Z-report. */
  async zReports(a: TenantAuth, q: Pick<ReportZQuery, "from" | "to" | "branchId">) {
    const { range, ids, truncated, timezone } = await withTenant(
      this.prisma,
      a.tenantId,
      async (tx) => {
        const t = await tx.tenant.findUniqueOrThrow({ where: { id: a.tenantId }, select: { timezone: true } });
        const range = resolveRange(q, t.timezone);
        if (q.branchId && !(await tx.branch.findFirst({ where: { tenantId: a.tenantId, id: q.branchId }, select: { id: true } })))
          throw new NotFoundException({ code: "NOT_FOUND", message: "Branch not found", fields: { branchId: ["Branch not found"] } });
        const rows = await tx.registerSession.findMany({
          where: { tenantId: a.tenantId, openedAt: { gte: range.start, lt: range.end }, ...(q.branchId ? { branchId: q.branchId } : {}) },
          select: { id: true },
          orderBy: [{ openedAt: "desc" }, { id: "desc" }],
          take: Z_LIST_MAX + 1,
        });
        return { range, ids: rows.slice(0, Z_LIST_MAX).map((r) => r.id), truncated: rows.length > Z_LIST_MAX, timezone: t.timezone };
      },
      { userId: a.userId },
    );
    // One batch (no query per session); past Z_LIST_MAX sessions the newest are kept and `truncated` says so.
    const data = await this.register.getMany(a, ids);
    return { from: range.from, to: range.to, days: range.days, timezone, branchId: q.branchId ?? null, truncated, data };
  }
}
