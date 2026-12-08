// GET /reports/calls (Phase 15, Dev B; PLAN.md §12 phase 15 "call analytics (volume, answer rate, AI-booked revenue,
// outcomes, sentiment)"). Read from the views of migration 20261210000500 (report_call_facts, report_ai_bookings),
// which hold the definitions; the totals here only add them up over the salon's days.
// The metrics follow ai-agent-platform's call stats (apps/api/src/modules/voice/repositories/call.repository.ts
// `stats`: total, completed, failed, missed, average duration, status distribution, calls per day) and its analytics
// overview (analytics.service.ts: incoming/outgoing calls, appointments booked by AI), on our call rows:
// - volume: real calls (no browser test calls, not deleted) created in the range, inbound and outbound;
// - answer rate (inbound): answered ÷ settled inbound calls, where answered = taken by the AI receptionist or put
//   through to the salon's phone and answered there, settled = no longer queued or ringing; still ringing isn't counted
//   either way. null when there is no settled inbound call;
// - reach rate (outbound): a person picked up the AI's call ÷ settled outbound calls (voicemail is not reached);
// - average duration: of answered calls with a duration (seconds from answer to end, as the voice service saves it);
// - AI bookings: appointments a call's book_appointment tool made (each once, however many runs named it), on the
//   first run's day, in the range. AI-booked revenue: what those visits brought in once completed
//   (report_appointment_revenue: the service and product lines before tax, less refunds on them; added up in cents,
//   answered as a decimal string as all money in the API); null when the POS module is off (no sales are rung up), as
//   the dashboard's money;
// - missed (inbound): over and not answered by a person or the AI (a machine that took it included);
// - per day: inbound, outbound, answered (inbound calls answered), reached (outbound calls a person picked up), missed;
// - outcomes and sentiment: the post-call summaries of the range's calls; "none" = an answered call without a summary
//   (nothing was said, or the summary hasn't run yet). Unanswered calls have no outcome and aren't in the list.
// Call cost is not reported: calls.cost is never filled (no provider price is read), so it would always be 0.
import { Inject, Injectable } from "@nestjs/common";
import type { TenantDb } from "@salon/db";
import { fromCents } from "@salon/domain";
import type { TenantAuth } from "../../common/auth-context";
import { REPORTS_DB } from "../../infra/infra.module";
import { reportTx } from "../reports/report-db";
import { type Days, resolveDays } from "./range";

export const CALL_OUTCOMES = ["booked", "rescheduled", "cancelled", "feedback", "info", "transfer", "voicemail", "no_outcome"] as const;
export const SENTIMENTS = ["positive", "neutral", "negative"] as const;

export interface CallReport {
  from: string;
  to: string;
  timezone: string;
  currency: string;
  /** Is the AI receptionist set up: a live agent, and a number that is active. */
  setup: { liveAgents: number; activeNumbers: number };
  totals: {
    calls: number;
    inbound: number;
    outbound: number;
    inboundAnswered: number;
    inboundAnsweredByAi: number;
    inboundAnsweredBySalon: number;
    inboundMissed: number;
    inboundRinging: number;
    answerRate: number | null;
    outboundReached: number;
    outboundVoicemail: number;
    outboundNotReached: number;
    outboundRinging: number;
    reachRate: number | null;
    talkSeconds: number;
    avgDurationS: number | null;
    aiBookings: number;
    aiBookingsCompleted: number;
    /** Decimal string, as all money in the API (added up in whole cents); null when the POS module is off. */
    aiBookedRevenue: string | null;
  };
  /** answered: inbound calls answered; reached: outbound calls a person picked up. */
  days: Array<{ date: string; inbound: number; outbound: number; answered: number; reached: number; missed: number; aiBookings: number }>;
  outcomes: Array<{ outcome: (typeof CALL_OUTCOMES)[number] | "none"; count: number }>;
  sentiment: Array<{ sentiment: (typeof SENTIMENTS)[number]; count: number }>;
}

const n = (v: unknown) => Number(v ?? 0);
const rate = (num: number, den: number) => (den > 0 ? Math.round((num / den) * 10_000) / 10_000 : null);

@Injectable()
export class CallReportService {
  constructor(@Inject(REPORTS_DB) private readonly db: TenantDb) {}

  async report(a: TenantAuth, q: { from?: string; to?: string }, now = Date.now()): Promise<CallReport> {
    return reportTx(
      this.db,
      a,
      async (tx) => {
        const t = await tx.tenant.findUniqueOrThrow({ where: { id: a.tenantId }, select: { timezone: true, currency: true, enabledModules: true } });
        const pos = t.enabledModules.includes("pos") && a.modules.includes("pos");
        const r: Days = resolveDays(q, t.timezone, now);
        const tid = a.tenantId;
        const [tot] = await tx.$queryRaw<Record<string, unknown>[]>`
          SELECT
            count(*)::int AS calls,
            count(*) FILTER (WHERE direction = 'inbound')::int AS inbound,
            count(*) FILTER (WHERE direction = 'outbound')::int AS outbound,
            count(*) FILTER (WHERE direction = 'inbound' AND answered)::int AS inbound_answered,
            count(*) FILTER (WHERE direction = 'inbound' AND answered AND answered_by = 'ai')::int AS inbound_ai,
            count(*) FILTER (WHERE direction = 'inbound' AND answered AND answered_by = 'salon')::int AS inbound_salon,
            count(*) FILTER (WHERE missed)::int AS inbound_missed,
            count(*) FILTER (WHERE direction = 'inbound' AND NOT settled)::int AS inbound_ringing,
            count(*) FILTER (WHERE direction = 'inbound' AND settled)::int AS inbound_settled,
            count(*) FILTER (WHERE direction = 'outbound' AND answered)::int AS outbound_reached,
            count(*) FILTER (WHERE voicemail)::int AS outbound_voicemail,
            count(*) FILTER (WHERE direction = 'outbound' AND settled AND NOT answered AND NOT voicemail)::int AS outbound_not_reached,
            count(*) FILTER (WHERE direction = 'outbound' AND NOT settled)::int AS outbound_ringing,
            count(*) FILTER (WHERE direction = 'outbound' AND settled)::int AS outbound_settled,
            coalesce(sum(duration_s) FILTER (WHERE answered AND duration_s IS NOT NULL), 0)::bigint AS talk_s,
            count(*) FILTER (WHERE answered AND duration_s IS NOT NULL)::int AS timed
          FROM report_call_facts
          WHERE tenant_id = ${tid}::uuid AND created_at >= ${r.start} AND created_at < ${r.end}`;
        const daily = await tx.$queryRaw<Array<{ day: string; inbound: number; outbound: number; answered: number; reached: number; missed: number }>>`
          SELECT to_char(created_at AT TIME ZONE ${r.timezone}, 'YYYY-MM-DD') AS day,
                 count(*) FILTER (WHERE direction = 'inbound')::int AS inbound,
                 count(*) FILTER (WHERE direction = 'outbound')::int AS outbound,
                 count(*) FILTER (WHERE direction = 'inbound' AND answered)::int AS answered,
                 count(*) FILTER (WHERE direction = 'outbound' AND answered)::int AS reached,
                 count(*) FILTER (WHERE missed)::int AS missed
          FROM report_call_facts
          WHERE tenant_id = ${tid}::uuid AND created_at >= ${r.start} AND created_at < ${r.end}
          GROUP BY 1`;
        const outcomes = await tx.$queryRaw<Array<{ outcome: string | null; count: number }>>`
          SELECT outcome::text AS outcome, count(*)::int AS count FROM report_call_facts
          WHERE tenant_id = ${tid}::uuid AND created_at >= ${r.start} AND created_at < ${r.end} AND (answered OR outcome IS NOT NULL) GROUP BY 1`;
        const moods = await tx.$queryRaw<Array<{ sentiment: string; count: number }>>`
          SELECT sentiment::text AS sentiment, count(*)::int AS count FROM report_call_facts
          WHERE tenant_id = ${tid}::uuid AND created_at >= ${r.start} AND created_at < ${r.end} AND sentiment IS NOT NULL GROUP BY 1`;
        const booked = await tx.$queryRaw<Array<{ day: string; bookings: number; completed: number; revenue: bigint }>>`
          SELECT to_char(booked_at AT TIME ZONE ${r.timezone}, 'YYYY-MM-DD') AS day,
                 count(*)::int AS bookings,
                 count(*) FILTER (WHERE appointment_status = 'completed')::int AS completed,
                 coalesce(sum(revenue_minor), 0)::bigint AS revenue
          FROM (
            -- One booking per appointment: a tool run retried (two successful runs naming the same booking) counts once,
            -- on its first run's day.
            SELECT DISTINCT ON (x.appointment_id) x.* FROM report_ai_bookings x
            WHERE x.tenant_id = ${tid}::uuid AND x.call_id IS NOT NULL
              AND EXISTS (SELECT 1 FROM report_call_facts f WHERE f.tenant_id = x.tenant_id AND f.call_id = x.call_id)
            ORDER BY x.appointment_id, x.booked_at, x.tool_execution_id
          ) b
          WHERE b.booked_at >= ${r.start} AND b.booked_at < ${r.end}
          GROUP BY 1`;
        const liveAgents = await tx.agent.count({ where: { tenantId: tid, deletedAt: null, status: "live" } });
        const activeNumbers = await tx.phoneNumber.count({ where: { tenantId: tid, deletedAt: null, status: "active" } });

        const byDay = new Map(daily.map((d) => [d.day, d]));
        const bookDay = new Map(booked.map((d) => [d.day, d]));
        const timed = n(tot?.timed);
        const talk = n(tot?.talk_s);
        const outcomeCount = new Map(outcomes.map((o) => [o.outcome ?? "none", n(o.count)]));
        return {
          from: r.from,
          to: r.to,
          timezone: r.timezone,
          currency: t.currency,
          setup: { liveAgents, activeNumbers },
          totals: {
            calls: n(tot?.calls),
            inbound: n(tot?.inbound),
            outbound: n(tot?.outbound),
            inboundAnswered: n(tot?.inbound_answered),
            inboundAnsweredByAi: n(tot?.inbound_ai),
            inboundAnsweredBySalon: n(tot?.inbound_salon),
            inboundMissed: n(tot?.inbound_missed),
            inboundRinging: n(tot?.inbound_ringing),
            answerRate: rate(n(tot?.inbound_answered), n(tot?.inbound_settled)),
            outboundReached: n(tot?.outbound_reached),
            outboundVoicemail: n(tot?.outbound_voicemail),
            outboundNotReached: n(tot?.outbound_not_reached),
            outboundRinging: n(tot?.outbound_ringing),
            reachRate: rate(n(tot?.outbound_reached), n(tot?.outbound_settled)),
            talkSeconds: talk,
            avgDurationS: timed ? Math.round(talk / timed) : null,
            aiBookings: booked.reduce((s, d) => s + n(d.bookings), 0),
            aiBookingsCompleted: booked.reduce((s, d) => s + n(d.completed), 0),
            aiBookedRevenue: pos ? fromCents(booked.reduce((s, d) => s + n(d.revenue), 0)) : null,
          },
          days: r.dates.map((date) => {
            const d = byDay.get(date);
            return { date, inbound: n(d?.inbound), outbound: n(d?.outbound), answered: n(d?.answered), reached: n(d?.reached), missed: n(d?.missed), aiBookings: n(bookDay.get(date)?.bookings) };
          }),
          outcomes: [...CALL_OUTCOMES, "none" as const].map((outcome) => ({ outcome, count: outcomeCount.get(outcome) ?? 0 })),
          sentiment: SENTIMENTS.map((sentiment) => ({ sentiment, count: n(moods.find((m) => m.sentiment === sentiment)?.count) })),
        };
      },
    );
  }
}
