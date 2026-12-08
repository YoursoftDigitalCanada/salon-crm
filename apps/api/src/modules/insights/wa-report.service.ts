// GET /reports/whatsapp (Phase 15, Dev B; PLAN.md §12 phase 15 "WhatsApp analytics (delivery/read, bot bookings,
// cost)"). Messages are read from the report_wa_messages view (migration 20261210000600), which holds the definitions:
// - sent: messages Meta took (sent, delivered or read, or failed after Meta took it: it has Meta's message id);
//   notSent: failed before Meta took it (no message id); failed: Meta said it failed (even after delivered);
// - a message is counted on the salon day it went out (sent_at), or the day it was made while it hasn't;
// - delivery rate: delivered (delivered or read) ÷ sent; read rate: read ÷ delivered (recipients who turned read
//   receipts off never show as read, so this is a lower bound); null when there is nothing to divide by;
// - received: messages clients wrote in WhatsApp conversations not deleted (messages have no soft delete);
// - bookings: appointments with source `whatsapp`, made in the range, in three parts: byAi, the WhatsApp AI's
//   book_appointment tool (report_ai_bookings on a conversation); byFlow, the rest booked through
//   PublicService.bookFromWhatsApp (the booking Flow: no member added it, created_by null); other, added by a member
//   with source WhatsApp. revenue: report_appointment_revenue's (a completed visit's service and product lines before
//   tax, less refunds on them; a decimal string), null when the POS module is off;
// - cost: only what Meta reports, in the WhatsApp account's currency (review log #71), counted exactly as
//   GET /whatsapp/costs does (WaCostsService's tallyWaCosts): messages Meta priced (wa_message_costs, by when the
//   status came) in the range's instants, and Meta's daily charges (wa_cost_days) for the range's dates — Meta's days
//   are UTC days, so they are matched by date, not converted to the salon's time.
import { Inject, Injectable } from "@nestjs/common";
import type { TenantDb } from "@salon/db";
import { fromCents } from "@salon/domain";
import type { TenantAuth } from "../../common/auth-context";
import { REPORTS_DB } from "../../infra/infra.module";
import { reportTx } from "../reports/report-db";
import { tallyWaCosts, type WaCostsView } from "../whatsapp/wa-costs.service";
import { resolveDays } from "./range";

export interface WhatsAppReport {
  from: string;
  to: string;
  timezone: string;
  currency: string;
  /** A WhatsApp number is connected now. */
  connected: boolean;
  totals: {
    messages: number;
    queued: number;
    sent: number;
    notSent: number;
    delivered: number;
    read: number;
    failed: number;
    deliveryRate: number | null;
    readRate: number | null;
    botReplies: number;
    received: number;
  };
  days: Array<{ date: string; sent: number; delivered: number; read: number; failed: number; notSent: number; received: number }>;
  events: Array<{ event: string; sent: number; delivered: number; read: number; failed: number; notSent: number }>;
  bookings: { total: number; byAi: number; byFlow: number; other: number; completed: number; cancelled: number; revenue: string | null };
  cost: Pick<WaCostsView, "currency" | "syncedAt" | "categories" | "totalCost">;
}

const n = (v: unknown) => Number(v ?? 0);
const rate = (num: number, den: number) => (den > 0 ? Math.round((num / den) * 10_000) / 10_000 : null);
/** Most frequent message kinds shown; the rest add up under "other". */
const TOP_EVENTS = 12;

@Injectable()
export class WaReportService {
  constructor(@Inject(REPORTS_DB) private readonly db: TenantDb) {}

  async report(a: TenantAuth, q: { from?: string; to?: string }, now = Date.now()): Promise<WhatsAppReport> {
    return reportTx(
      this.db,
      a,
      async (tx) => {
        const t = await tx.tenant.findUniqueOrThrow({ where: { id: a.tenantId }, select: { timezone: true, currency: true, enabledModules: true } });
        const pos = t.enabledModules.includes("pos") && a.modules.includes("pos");
        const r = resolveDays(q, t.timezone, now);
        const tid = a.tenantId;
        const [tot] = await tx.$queryRaw<Record<string, unknown>[]>`
          SELECT count(*)::int AS messages,
                 count(*) FILTER (WHERE queued)::int AS queued,
                 count(*) FILTER (WHERE sent)::int AS sent,
                 count(*) FILTER (WHERE not_sent)::int AS not_sent,
                 count(*) FILTER (WHERE delivered)::int AS delivered,
                 count(*) FILTER (WHERE read)::int AS read,
                 count(*) FILTER (WHERE failed)::int AS failed,
                 count(*) FILTER (WHERE bot)::int AS bot
          FROM report_wa_messages WHERE tenant_id = ${tid}::uuid AND at >= ${r.start} AND at < ${r.end}`;
        const daily = await tx.$queryRaw<Array<{ day: string; sent: number; delivered: number; read: number; failed: number; not_sent: number }>>`
          SELECT to_char(at AT TIME ZONE ${r.timezone}, 'YYYY-MM-DD') AS day,
                 count(*) FILTER (WHERE sent)::int AS sent, count(*) FILTER (WHERE delivered)::int AS delivered,
                 count(*) FILTER (WHERE read)::int AS read, count(*) FILTER (WHERE failed)::int AS failed,
                 count(*) FILTER (WHERE not_sent)::int AS not_sent
          FROM report_wa_messages WHERE tenant_id = ${tid}::uuid AND at >= ${r.start} AND at < ${r.end} GROUP BY 1`;
        const events = await tx.$queryRaw<Array<{ event: string; sent: number; delivered: number; read: number; failed: number; not_sent: number }>>`
          SELECT event, count(*) FILTER (WHERE sent)::int AS sent, count(*) FILTER (WHERE delivered)::int AS delivered,
                 count(*) FILTER (WHERE read)::int AS read, count(*) FILTER (WHERE failed)::int AS failed,
                 count(*) FILTER (WHERE not_sent)::int AS not_sent
          FROM report_wa_messages WHERE tenant_id = ${tid}::uuid AND at >= ${r.start} AND at < ${r.end}
          GROUP BY event ORDER BY count(*) FILTER (WHERE sent) DESC, event`;
        const received = await tx.$queryRaw<Array<{ day: string; count: number }>>`
          SELECT to_char(m.created_at AT TIME ZONE ${r.timezone}, 'YYYY-MM-DD') AS day, count(*)::int AS count
          FROM messages m JOIN conversations c ON c.tenant_id = m.tenant_id AND c.id = m.conversation_id
          WHERE m.tenant_id = ${tid}::uuid AND c.channel = 'whatsapp' AND c.deleted_at IS NULL AND m.direction = 'inbound'
            AND m.created_at >= ${r.start} AND m.created_at < ${r.end}
          GROUP BY 1`;
        // The AI's bookings are read once, from the tool runs on WhatsApp conversations since the range began (an
        // appointment is made by the tool run that books it, so never before it), then joined.
        const [book] = await tx.$queryRaw<Record<string, unknown>[]>`
          WITH ai AS MATERIALIZED (
            SELECT DISTINCT b.appointment_id FROM report_ai_bookings b
            WHERE b.tenant_id = ${tid}::uuid AND b.conversation_id IS NOT NULL AND b.booked_at >= ${r.start}
          )
          SELECT count(*)::int AS total,
                 count(ai.appointment_id)::int AS by_ai,
                 count(*) FILTER (WHERE ai.appointment_id IS NULL AND ar.created_by IS NULL)::int AS by_flow,
                 count(*) FILTER (WHERE ar.status = 'completed')::int AS completed,
                 count(*) FILTER (WHERE ar.status = 'cancelled')::int AS cancelled,
                 coalesce(sum(ar.revenue_minor), 0)::bigint AS revenue
          FROM report_appointment_revenue ar
          LEFT JOIN ai ON ai.appointment_id = ar.appointment_id
          WHERE ar.tenant_id = ${tid}::uuid AND ar.source = 'whatsapp' AND ar.created_at >= ${r.start} AND ar.created_at < ${r.end}`;
        const msgs = await tx.waMessageCost.groupBy({ by: ["category", "billable"], where: { tenantId: tid, at: { gte: r.start, lt: r.end } }, _count: { _all: true } });
        const charges = await tx.waCostDay.findMany({
          where: { tenantId: tid, day: { gte: new Date(`${r.from}T00:00:00Z`), lte: new Date(`${r.to}T00:00:00Z`) } },
          select: { category: true, cost: true, currency: true, updatedAt: true },
        });
        const connected = (await tx.waAccount.count({ where: { tenantId: tid, status: "connected", deletedAt: null } })) > 0;

        const sent = n(tot?.sent);
        const delivered = n(tot?.delivered);
        const byDay = new Map(daily.map((d) => [d.day, d]));
        const inByDay = new Map(received.map((d) => [d.day, n(d.count)]));
        const top = events.slice(0, TOP_EVENTS).map((e) => ({ event: e.event, sent: n(e.sent), delivered: n(e.delivered), read: n(e.read), failed: n(e.failed), notSent: n(e.not_sent) }));
        const rest = events.slice(TOP_EVENTS);
        const add = (k: "sent" | "delivered" | "read" | "failed" | "not_sent") => rest.reduce((s, e) => s + n(e[k]), 0);
        if (rest.length) top.push({ event: "other", sent: add("sent"), delivered: add("delivered"), read: add("read"), failed: add("failed"), notSent: add("not_sent") });
        const total = n(book?.total);
        const byAi = n(book?.by_ai);
        const byFlow = n(book?.by_flow);
        return {
          from: r.from,
          to: r.to,
          timezone: r.timezone,
          currency: t.currency,
          connected,
          totals: {
            messages: n(tot?.messages),
            queued: n(tot?.queued),
            sent,
            notSent: n(tot?.not_sent),
            delivered,
            read: n(tot?.read),
            failed: n(tot?.failed),
            deliveryRate: rate(delivered, sent),
            readRate: rate(n(tot?.read), delivered),
            botReplies: n(tot?.bot),
            received: received.reduce((s, d) => s + n(d.count), 0),
          },
          days: r.dates.map((date) => {
            const d = byDay.get(date);
            return { date, sent: n(d?.sent), delivered: n(d?.delivered), read: n(d?.read), failed: n(d?.failed), notSent: n(d?.not_sent), received: inByDay.get(date) ?? 0 };
          }),
          events: top,
          bookings: { total, byAi, byFlow, other: total - byAi - byFlow, completed: n(book?.completed), cancelled: n(book?.cancelled), revenue: pos ? fromCents(n(book?.revenue)) : null },
          cost: tallyWaCosts(msgs, charges),
        };
      },
    );
  }
}
