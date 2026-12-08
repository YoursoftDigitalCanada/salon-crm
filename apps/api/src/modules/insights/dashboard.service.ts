// GET /reports/dashboard: the home page (Phase 15, Dev B; PLAN.md §2K "Dashboard: today's appointments, revenue today
// + 7-day sparkline, KPIs, notifications, my tasks, week calendar, goals"; §10 "Dashboard → real APIs"). Notifications
// (GET /notifications) and my tasks (GET /tasks?mine=true) are their own routes (Phase 14); everything else is here.
// "Today" is the salon's today in its time zone (tenants.timezone, as the Calls and Tasks routes), DST-aware.
//
// What each member gets follows PLAN.md §7 (each part is null when they may not see it, so the page hides it):
// - money (revenue today, its 7-day sparkline, the revenue chart): `reports.all` ("Reports (all / own commission)": owners
//   and managers; staff only see their own commission, on the commissions report) and the POS module (sales are rung
//   up there). The front desk and staff never get an amount;
// - appointments (today's, the week calendar, the appointments tile): `appointments.all` for the whole salon,
//   `appointments.own` for the member's own (the appointments with one of their services), with the bookings module;
// - new clients: `clients.view` with the CRM module; lead sources: the Leads page's rule (`clients.view` or
//   `clients.edit`, CRM module);
// - no-show rate: `reports.all` with the bookings module; review ratings: the Reviews page's rule (`clients.view`,
//   bookings module);
// - goals: this salon month's sales targets: active stylists' monthly targets above 0 and their revenue before tax this
//   month (the one revenue definition, rpt_revenue's ex_tax; the staff report's figure, kept equal to it by a test),
//   for whoever sees money, with the bookings module (the staff report's); null when no stylist has a target above 0.
//   A salon-wide goal other than its stylists' is to be confirmed (Dev A's note).
// The week calendar's other weeks come from GET /reports/dashboard/week?week=N (the same rules), so its arrows don't
// reread the whole dashboard.
// Revenue is the one definition every report uses (Dev A's rpt_revenue view, reports/revenue.ts): a counted sale's
// lines and tip on the salon day it was paid in full, less money given back on the day it was given back, tax and tips
// included; wallet top-ups and gift cards sold are not revenue (the visit they pay for later is). It is read from the
// view, not worked out here. Money is added up in whole cents and answered as decimal strings ("12.34").
import { Inject, Injectable } from "@nestjs/common";
import { Prisma, type TenantDb, type Tx } from "@salon/db";
import { fromCents } from "@salon/domain";
import { z } from "zod";
import type { TenantAuth } from "../../common/auth-context";
import { REPORTS_DB } from "../../infra/infra.module";
import { reportTx } from "../reports/report-db";
import { addDays, dayRange, salonToday } from "./range";

export const dashboardQuerySchema = z.object({
  /** The week calendar: 0 = this week (Monday to Sunday, salon days), -1 last week, 1 next week… */
  week: z.coerce.number().int().min(-104).max(104).default(0),
});
export type DashboardQuery = z.infer<typeof dashboardQuerySchema>;

/** Statuses of a booking still to happen or happening (the booked ones are these plus completed and no-show). */
const UPCOMING = ["pending", "confirmed"];
const IN_SALON = ["checked_in", "in_progress"];
/** Appointments shown in today's list and per day in the week calendar. */
const TODAY_ITEMS = 50;
const WEEK_ITEMS = 3;

export interface DashboardAppointment {
  id: string;
  refCode: string;
  startsAt: string;
  endsAt: string;
  status: string;
  client: string | null;
  services: string[];
  staff: string[];
}

export interface DashboardView {
  today: string;
  timezone: string;
  currency: string;
  can: { money: boolean; appointments: "all" | "own" | null; clients: boolean; leads: boolean; reviews: boolean; noShows: boolean; goals: boolean };
  appointments: null | {
    booked: number;
    upcoming: number;
    inSalon: number;
    completed: number;
    noShow: number;
    cancelled: number;
    sameDayLastWeek: number;
    last7: Array<{ date: string; count: number }>;
    items: DashboardAppointment[];
  };
  revenue: null | {
    today: string;
    sameDayLastWeek: string;
    salesToday: number;
    week: Array<{ date: string; amount: string }>;
    month: Array<{ date: string; amount: string }>;
    year: Array<{ month: string; amount: string }>;
  };
  newClients: null | { last7: number; previous7: number; days: Array<{ date: string; count: number }> };
  noShowRate: null | { last30: number | null; previous30: number | null };
  week: null | { start: string; days: Array<{ date: string; count: number; items: DashboardAppointment[] }> };
  leadSources: null | { month: string; sources: Array<{ source: string; count: number }> };
  reviews: null | { count: number; average: number | null; byRating: Array<{ rating: number; count: number }> };
  goals: null | {
    month: string;
    from: string;
    to: string;
    /** The stylists' targets for the whole month and their sales before tax so far (decimal strings). */
    target: string;
    sales: string;
    /** sales ÷ target (a fraction; null without a target). */
    attainment: number | null;
    staff: Array<{ staffId: string; name: string; target: string; sales: string; attainment: number | null }>;
  };
}

const n = (v: unknown) => Number(v ?? 0);
const name = (c: { firstName: string; lastName: string | null } | null) => (c ? [c.firstName, c.lastName].filter(Boolean).join(" ") : null);
/** The Monday (YYYY-MM-DD) of the week a date is in. */
export function mondayOf(date: string): string {
  const wd = new Date(`${date}T00:00:00Z`).getUTCDay();
  return addDays(date, -((wd + 6) % 7));
}
/** "YYYY-MM" of the 12 months that end with the month of `date`, oldest first. */
export function last12Months(date: string): string[] {
  const [y, m] = date.split("-").map(Number) as [number, number];
  return Array.from({ length: 12 }, (_, i) => {
    const k = y * 12 + (m - 1) - (11 - i);
    return `${Math.floor(k / 12)}-${String((k % 12) + 1).padStart(2, "0")}`;
  });
}

@Injectable()
export class DashboardService {
  constructor(@Inject(REPORTS_DB) private readonly db: TenantDb) {}

  /** Who may see which part (PLAN.md §7, as in the header) and the salon's day. */
  private async access(tx: Tx, a: TenantAuth, now: number) {
    const t = await tx.tenant.findUniqueOrThrow({ where: { id: a.tenantId }, select: { timezone: true, currency: true, enabledModules: true } });
    const mod = (m: string) => t.enabledModules.includes(m) && a.modules.includes(m);
    const can = (p: string) => a.perms.includes(p as never);
    const scope: "all" | "own" | null = !mod("bookings") ? null : can("appointments.all") ? "all" : can("appointments.own") ? "own" : null;
    return { t, tz: t.timezone, mod, can, scope, today: salonToday(now, t.timezone) };
  }

  /** The week calendar alone (GET /reports/dashboard/week): null when the member sees no appointments. */
  async weekView(a: TenantAuth, q: DashboardQuery, now = Date.now()): Promise<{ today: string; timezone: string; week: DashboardView["week"] }> {
    return reportTx(
      this.db,
      a,
      async (tx) => {
        const { tz, scope, today } = await this.access(tx, a, now);
        const mine = scope === "own";
        return { today, timezone: tz, week: scope ? await this.week(tx, a.tenantId, tz, addDays(mondayOf(today), q.week * 7), mine, mine ? a.staffId : null) : null };
      },
    );
  }

  async view(a: TenantAuth, q: DashboardQuery, now = Date.now()): Promise<DashboardView> {
    return reportTx(
      this.db,
      a,
      async (tx) => {
        const { t, tz, mod, can, scope, today } = await this.access(tx, a, now);
        const allowed = {
          money: can("reports.all") && mod("pos"),
          appointments: scope,
          clients: can("clients.view") && mod("crm"),
          leads: (can("clients.view") || can("clients.edit")) && mod("crm"),
          reviews: can("clients.view") && mod("bookings"),
          noShows: can("reports.all") && mod("bookings"),
          // The staff report's rule (reports.all, bookings module) and money's (POS).
          goals: can("reports.all") && mod("pos") && mod("bookings"),
        };
        // A member who sees only their own diary but isn't a staff member has no appointments of their own.
        const staffId = scope === "own" ? a.staffId : null;
        const mine = scope === "own";
        return {
          today,
          timezone: tz,
          currency: t.currency,
          can: allowed,
          appointments: scope ? await this.appointments(tx, a.tenantId, tz, today, mine, staffId) : null,
          revenue: allowed.money ? await this.revenue(tx, a.tenantId, tz, today) : null,
          newClients: allowed.clients ? await this.newClients(tx, a.tenantId, tz, today) : null,
          noShowRate: allowed.noShows ? await this.noShows(tx, a.tenantId, tz, today) : null,
          week: scope ? await this.week(tx, a.tenantId, tz, addDays(mondayOf(today), q.week * 7), mine, staffId) : null,
          leadSources: allowed.leads ? await this.leadSources(tx, a.tenantId, tz, today) : null,
          reviews: allowed.reviews ? await this.reviews(tx, a.tenantId, tz, today) : null,
          goals: allowed.goals ? await this.goals(tx, a.tenantId, tz, today) : null,
        };
      },
    );
  }

  /**
   * This salon month's targets and sales so far, in one query: the active stylists with a monthly target above 0, and
   * each one's revenue before tax over the month's salon days (rpt_revenue's ex_tax by stylist, as the staff report).
   * The whole month's target is the targets as set.
   */
  private async goals(tx: Tx, tenantId: string, tz: string, today: string): Promise<DashboardView["goals"]> {
    const month = today.slice(0, 7);
    const [y, m] = month.split("-").map(Number) as [number, number];
    const from = `${month}-01`;
    const to = `${month}-${String(new Date(Date.UTC(y, m, 0)).getUTCDate()).padStart(2, "0")}`;
    const r = dayRange(from, to, tz);
    const rows = await tx.$queryRaw<Array<{ id: string; name: string; target: bigint; sold: bigint }>>`
      WITH people AS (
        SELECT id, name, sort, round(monthly_target * 100)::bigint AS target FROM staff
        WHERE tenant_id = ${tenantId}::uuid AND deleted_at IS NULL AND is_active AND monthly_target > 0
      ), sold AS (
        SELECT staff_id, round(sum(ex_tax) * 100)::bigint AS minor FROM rpt_revenue
        WHERE tenant_id = ${tenantId}::uuid AND at >= ${r.start} AND at < ${r.end} AND staff_id IN (SELECT id FROM people)
        GROUP BY 1
      )
      SELECT p.id::text AS id, p.name, p.target, coalesce(s.minor, 0)::bigint AS sold
      FROM people p LEFT JOIN sold s ON s.staff_id = p.id
      ORDER BY p.sort, p.name`;
    if (!rows.length) return null;
    const pct = (part: number, whole: number) => (whole > 0 ? Math.round((part / whole) * 10_000) / 10_000 : null);
    const staff = rows.map((x) => ({ staffId: x.id, name: x.name, target: n(x.target), sales: n(x.sold) }));
    const target = staff.reduce((s, x) => s + x.target, 0);
    const sales = staff.reduce((s, x) => s + x.sales, 0);
    return {
      month,
      from,
      to,
      target: fromCents(target),
      sales: fromCents(sales),
      attainment: pct(sales, target),
      staff: staff.map((x) => ({ staffId: x.staffId, name: x.name, target: fromCents(x.target), sales: fromCents(x.sales), attainment: pct(x.sales, x.target) })),
    };
  }

  /** Appointments of a day range: the salon's, or (own) those with one of the member's services, never deleted. */
  private filter(tenantId: string, start: Date, end: Date, mine: boolean, staffId: string | null) {
    return {
      tenantId,
      deletedAt: null,
      startsAt: { gte: start, lt: end },
      ...(mine ? { appointmentItems: { some: { staffId: staffId ?? "00000000-0000-0000-0000-000000000000", deletedAt: null } } } : {}),
    };
  }

  private async items(tx: Tx, where: object, mine: boolean, staffId: string | null, take: number): Promise<DashboardAppointment[]> {
    const rows = await tx.appointment.findMany({
      where,
      orderBy: [{ startsAt: "asc" }, { id: "asc" }],
      take,
      select: {
        id: true,
        refCode: true,
        startsAt: true,
        endsAt: true,
        status: true,
        client: { select: { firstName: true, lastName: true } },
        appointmentItems: {
          where: { deletedAt: null, ...(mine ? { staffId: staffId ?? undefined } : {}) },
          orderBy: { startsAt: "asc" },
          select: { service: { select: { name: true } }, staff: { select: { name: true } } },
        },
      },
    });
    return rows.map((r) => ({
      id: r.id,
      refCode: r.refCode,
      startsAt: r.startsAt.toISOString(),
      endsAt: r.endsAt.toISOString(),
      status: r.status,
      client: name(r.client),
      services: r.appointmentItems.map((i) => i.service.name),
      staff: [...new Set(r.appointmentItems.map((i) => i.staff.name))],
    }));
  }

  private async appointments(tx: Tx, tenantId: string, tz: string, today: string, mine: boolean, staffId: string | null): Promise<NonNullable<DashboardView["appointments"]>> {
    const day = dayRange(today, today, tz);
    const groups = await tx.appointment.groupBy({ by: ["status"], where: this.filter(tenantId, day.start, day.end, mine, staffId), _count: { _all: true } });
    const count = (ss: string[]) => groups.filter((g) => ss.includes(g.status)).reduce((s, g) => s + g._count._all, 0);
    const week = dayRange(addDays(today, -7), today, tz);
    const daily = await tx.appointment.findMany({
      where: { ...this.filter(tenantId, week.start, week.end, mine, staffId), status: { not: "cancelled" } },
      select: { startsAt: true },
    });
    const per = new Map<string, number>();
    for (const d of daily) {
      const k = salonToday(d.startsAt.getTime(), tz);
      per.set(k, (per.get(k) ?? 0) + 1);
    }
    return {
      booked: count([...UPCOMING, ...IN_SALON, "completed", "no_show"]),
      upcoming: count(UPCOMING),
      inSalon: count(IN_SALON),
      completed: count(["completed"]),
      noShow: count(["no_show"]),
      cancelled: count(["cancelled"]),
      sameDayLastWeek: per.get(addDays(today, -7)) ?? 0,
      last7: week.dates.slice(1).map((date) => ({ date, count: per.get(date) ?? 0 })),
      items: await this.items(tx, { ...this.filter(tenantId, day.start, day.end, mine, staffId), status: { not: "cancelled" } }, mine, staffId, TODAY_ITEMS),
    };
  }

  /**
   * Revenue per salon day, in minor units: rpt_revenue's rows (the one definition) added up by the salon day they
   * fall on. `sales`: the counted sales with revenue paid that day (rpt_revenue's lines and tips; Dev A's count).
   */
  private async revenueByDay(tx: Tx, tenantId: string, tz: string, from: string, to: string): Promise<Map<string, { minor: number; sales: number }>> {
    const r = dayRange(from, to, tz);
    const rows = await tx.$queryRaw<Array<{ day: string; minor: bigint; sales: number }>>`
      SELECT to_char(at AT TIME ZONE ${tz}, 'YYYY-MM-DD') AS day, round(sum(amount) * 100)::bigint AS minor,
             count(DISTINCT sale_id) FILTER (WHERE kind IN ('line', 'tip'))::int AS sales
      FROM rpt_revenue WHERE tenant_id = ${tenantId}::uuid AND at >= ${r.start} AND at < ${r.end} GROUP BY 1`;
    return new Map(rows.map((x) => [x.day, { minor: n(x.minor), sales: n(x.sales) }]));
  }

  private async revenue(tx: Tx, tenantId: string, tz: string, today: string): Promise<NonNullable<DashboardView["revenue"]>> {
    const months = last12Months(today);
    const from = `${months[0]}-01`;
    const byDay = await this.revenueByDay(tx, tenantId, tz, from, today);
    const days = (k: number) => Array.from({ length: k }, (_, i) => addDays(today, i - (k - 1))).map((date) => ({ date, amount: fromCents(byDay.get(date)?.minor ?? 0) }));
    const byMonth = new Map<string, number>();
    for (const [date, v] of byDay) byMonth.set(date.slice(0, 7), (byMonth.get(date.slice(0, 7)) ?? 0) + v.minor);
    // The same weekday a week ago is always inside the 12 months read (they start on the 1st of the month 11 months back).
    const lastWeek = byDay.get(addDays(today, -7))?.minor ?? 0;
    return {
      today: fromCents(byDay.get(today)?.minor ?? 0),
      sameDayLastWeek: fromCents(lastWeek),
      salesToday: byDay.get(today)?.sales ?? 0,
      week: days(7),
      month: days(30),
      year: months.map((month) => ({ month, amount: fromCents(byMonth.get(month) ?? 0) })),
    };
  }

  private async newClients(tx: Tx, tenantId: string, tz: string, today: string): Promise<NonNullable<DashboardView["newClients"]>> {
    const r = dayRange(addDays(today, -13), today, tz);
    const rows = await tx.$queryRaw<Array<{ day: string; count: number }>>`
      SELECT to_char(created_at AT TIME ZONE ${tz}, 'YYYY-MM-DD') AS day, count(*)::int AS count FROM clients
      WHERE tenant_id = ${tenantId}::uuid AND deleted_at IS NULL AND created_at >= ${r.start} AND created_at < ${r.end} GROUP BY 1`;
    const per = new Map(rows.map((x) => [x.day, n(x.count)]));
    const days = r.dates.map((date) => ({ date, count: per.get(date) ?? 0 }));
    return { last7: days.slice(7).reduce((s, d) => s + d.count, 0), previous7: days.slice(0, 7).reduce((s, d) => s + d.count, 0), days: days.slice(7) };
  }

  /** No-shows ÷ (completed + no-shows) of the appointments in the 30 salon days to today, and the 30 before. */
  private async noShows(tx: Tx, tenantId: string, tz: string, today: string): Promise<NonNullable<DashboardView["noShowRate"]>> {
    const rate = async (from: string, to: string) => {
      const r = dayRange(from, to, tz);
      const g = await tx.appointment.groupBy({ by: ["status"], where: { tenantId, deletedAt: null, startsAt: { gte: r.start, lt: r.end }, status: { in: ["completed", "no_show"] } }, _count: { _all: true } });
      const done = g.find((x) => x.status === "completed")?._count._all ?? 0;
      const missed = g.find((x) => x.status === "no_show")?._count._all ?? 0;
      return done + missed ? Math.round((missed / (done + missed)) * 10_000) / 10_000 : null;
    };
    return { last30: await rate(addDays(today, -29), today), previous30: await rate(addDays(today, -59), addDays(today, -30)) };
  }

  /** A week's days: how many appointments each (not cancelled) and the first few, read in two queries. */
  private async week(tx: Tx, tenantId: string, tz: string, start: string, mine: boolean, staffId: string | null): Promise<NonNullable<DashboardView["week"]>> {
    const r = dayRange(start, addDays(start, 6), tz);
    const own = mine
      ? Prisma.sql`AND EXISTS (SELECT 1 FROM appointment_items i WHERE i.tenant_id = a.tenant_id AND i.appointment_id = a.id AND i.deleted_at IS NULL AND i.staff_id = ${staffId ?? "00000000-0000-0000-0000-000000000000"}::uuid)`
      : Prisma.empty;
    const firsts = await tx.$queryRaw<Array<{ id: string; day: string; count: number }>>`
      SELECT id::text AS id, day, count FROM (
        SELECT a.id, x.day, row_number() OVER (PARTITION BY x.day ORDER BY a.starts_at, a.id) AS rn, count(*) OVER (PARTITION BY x.day)::int AS count
        FROM appointments a CROSS JOIN LATERAL (SELECT to_char(a.starts_at AT TIME ZONE ${tz}, 'YYYY-MM-DD') AS day) x
        WHERE a.tenant_id = ${tenantId}::uuid AND a.deleted_at IS NULL AND a.status <> 'cancelled'
          AND a.starts_at >= ${r.start} AND a.starts_at < ${r.end} ${own}
      ) w WHERE rn <= ${WEEK_ITEMS}`;
    const items = firsts.length ? await this.items(tx, { tenantId, id: { in: firsts.map((f) => f.id) } }, mine, staffId, firsts.length) : [];
    const dayOf = new Map(firsts.map((f) => [f.id, f.day]));
    return {
      start,
      days: r.dates.map((date) => ({
        date,
        count: n(firsts.find((f) => f.day === date)?.count),
        items: items.filter((i) => dayOf.get(i.id) === date),
      })),
    };
  }

  /** Leads created this salon month, by where they came from (no source: "other"). */
  private async leadSources(tx: Tx, tenantId: string, tz: string, today: string): Promise<NonNullable<DashboardView["leadSources"]>> {
    const month = today.slice(0, 7);
    const r = dayRange(`${month}-01`, today, tz);
    const rows = await tx.$queryRaw<Array<{ source: string; count: number }>>`
      SELECT coalesce(nullif(source, ''), 'other') AS source, count(*)::int AS count FROM leads
      WHERE tenant_id = ${tenantId}::uuid AND deleted_at IS NULL AND created_at >= ${r.start} AND created_at < ${r.end}
      GROUP BY 1 ORDER BY 2 DESC, 1`;
    return { month, sources: rows.map((x) => ({ source: x.source, count: n(x.count) })) };
  }

  /** Reviews left in the 30 salon days to today: how many, the average and how many of each rating. */
  private async reviews(tx: Tx, tenantId: string, tz: string, today: string): Promise<NonNullable<DashboardView["reviews"]>> {
    const r = dayRange(addDays(today, -29), today, tz);
    const g = await tx.review.groupBy({ by: ["rating"], where: { tenantId, deletedAt: null, createdAt: { gte: r.start, lt: r.end } }, _count: { _all: true } });
    const count = g.reduce((s, x) => s + x._count._all, 0);
    const sum = g.reduce((s, x) => s + x.rating * x._count._all, 0);
    return {
      count,
      average: count ? Math.round((sum / count) * 100) / 100 : null,
      byRating: [5, 4, 3, 2, 1].map((rating) => ({ rating, count: g.find((x) => x.rating === rating)?._count._all ?? 0 })),
    };
  }
}
