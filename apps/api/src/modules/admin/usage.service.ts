// Phase 16 (Dev B): voice and WhatsApp usage across salons for the super-admin (PLAN.md §12 phase 16 "super-admin
// panel (… voice/WA usage …)", acceptance #23 "AI minutes and WhatsApp conversation costs show up … in the
// super-admin view"). One calendar month in UTC. Definitions (also in PLAN.md's review log):
// - AI call minutes: calls the AI was on (report_call_facts, Phase 15: real calls, no browser test calls, not deleted;
//   answered = picked up and not by a machine), less those put through to the salon's own phone (answered_by
//   'salon': the AI wasn't talking), by when the call was made (created_at in the month). Seconds = the sum of
//   duration_s (answer to end, as the voice service saves it; a call without one counts 0 s); minutes = seconds ÷ 60,
//   to one decimal. Calls = how many such calls.
// - WhatsApp: as GET /whatsapp/costs and the Phase 15 report count them (review log #71): charged messages = messages
//   Meta priced as billable (wa_message_costs.billable, by when Meta's status came, `at`), free = priced as free;
//   Meta's charges = wa_cost_days (Meta's own daily numbers, UTC days of the month) in the WhatsApp account's
//   currency. Charges are added up per currency and never across currencies: a total is one row per currency.
// - Billed (what billing counts against the plan, Dev A): usage_counters for the month (period yyyymm), as the worker's
//   billing job writes them hourly from app_plan_usage: aiMinutes = every call the AI took or placed, each started
//   minute counted; sms = texts sent; whatsapp = billable WhatsApp messages. null when billing hasn't counted the salon
//   for that month. Read as written, never recomputed here (billing's rule stays in one place).
// Later work (review note): the list is built in memory from the month's rows before paging; past a few thousand
// active salons it wants a materialised monthly table, and the tenant search a trigram index on name/slug/email.
import { BadRequestException, Injectable } from "@nestjs/common";
import { Prisma } from "@salon/db";
import { PlatformDb } from "./platform-db";

export interface MonthRange {
  month: string;
  start: Date;
  end: Date;
  /** The current month: its numbers are "so far" (the month isn't over). */
  soFar: boolean;
}

/**
 * "2026-12" (default: the current UTC month) → [first instant, first instant of the next month). A month after the
 * current one is refused (400 MONTH_IN_FUTURE: nothing has happened in it, and 0 would be a claim). The year is set
 * with setUTCFullYear, so a year under 100 is never read as 19xx (the schema refuses those anyway).
 */
export function monthRange(month: string | undefined, now = new Date()): MonthRange {
  const m = month ?? `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}`;
  const [y, mo] = m.split("-").map(Number) as [number, number];
  const at = (year: number, monthIndex: number) => {
    const d = new Date(Date.UTC(2000, 0, 1));
    d.setUTCFullYear(year, monthIndex, 1);
    return d;
  };
  const start = at(y, mo - 1);
  const end = at(y, mo);
  if (start > now) throw new BadRequestException({ code: "MONTH_IN_FUTURE", message: "That month hasn't started yet" });
  return { month: m, start, end, soFar: now < end };
}

export interface MoneyByCurrency {
  currency: string | null;
  amount: number;
}

export interface BilledUsage {
  aiMinutes: number;
  sms: number;
  whatsapp: number;
  /** When billing last counted (the newest counter). */
  countedAt: string;
}

export interface TenantUsage {
  month: string;
  voice: { calls: number; seconds: number; minutes: number };
  whatsapp: { chargedMessages: number; freeMessages: number; charges: MoneyByCurrency[] };
  billed: BilledUsage | null;
}

export interface UsageRow extends TenantUsage {
  tenant: { id: string; name: string; slug: string; currency: string };
}

const round1 = (n: number) => Math.round(n * 10) / 10;
const round4 = (n: number) => Math.round(n * 10_000) / 10_000;

@Injectable()
export class UsageService {
  constructor(private readonly platform: PlatformDb) {}

  /**
   * The salons with any voice or WhatsApp use in the month, most AI minutes first (then charged messages, name, id), a
   * page at a time (cursor = the last row's sort key), and the whole month's totals.
   */
  async month(
    month: string | undefined,
    now = new Date(),
    page: { cursor?: string; limit?: number } = {},
  ): Promise<{ month: string; soFar: boolean; from: string; to: string; data: UsageRow[]; next: string | null; totals: { voice: TenantUsage["voice"]; whatsapp: TenantUsage["whatsapp"]; billed: Omit<BilledUsage, "countedAt"> } }> {
    const r = monthRange(month, now);
    const rows = await this.rows(r, null);
    const limit = page.limit ?? 100;
    const after = page.cursor ? decodeUsageCursor(page.cursor) : null;
    const rest = after ? rows.filter((x) => compareUsage(sortKey(x), after) > 0) : rows;
    const data = rest.slice(0, limit);
    const next = rest.length > limit ? encodeUsageCursor(sortKey(data[data.length - 1]!)) : null;
    const totals = {
      voice: { calls: 0, seconds: 0, minutes: 0 },
      whatsapp: { chargedMessages: 0, freeMessages: 0, charges: [] as MoneyByCurrency[] },
      billed: { aiMinutes: 0, sms: 0, whatsapp: 0 },
    };
    const byCurrency = new Map<string | null, number>();
    for (const x of rows) {
      totals.voice.calls += x.voice.calls;
      totals.voice.seconds += x.voice.seconds;
      totals.whatsapp.chargedMessages += x.whatsapp.chargedMessages;
      totals.whatsapp.freeMessages += x.whatsapp.freeMessages;
      for (const c of x.whatsapp.charges) byCurrency.set(c.currency, (byCurrency.get(c.currency) ?? 0) + c.amount);
      if (x.billed) {
        totals.billed.aiMinutes += x.billed.aiMinutes;
        totals.billed.sms += x.billed.sms;
        totals.billed.whatsapp += x.billed.whatsapp;
      }
    }
    totals.voice.minutes = round1(totals.voice.seconds / 60);
    totals.whatsapp.charges = [...byCurrency].map(([currency, amount]) => ({ currency, amount: round4(amount) })).sort((a, b) => String(a.currency).localeCompare(String(b.currency)));
    return { month: r.month, soFar: r.soFar, from: r.start.toISOString(), to: r.end.toISOString(), data, next, totals };
  }

  /** One salon's month (the tenant detail page). */
  async forTenant(tenantId: string, now = new Date(), month?: string): Promise<TenantUsage> {
    const r = monthRange(month, now);
    const [row] = await this.rows(r, tenantId);
    return row ?? { month: r.month, voice: { calls: 0, seconds: 0, minutes: 0 }, whatsapp: { chargedMessages: 0, freeMessages: 0, charges: [] }, billed: null };
  }

  private async rows(r: MonthRange, tenantId: string | null): Promise<UsageRow[]> {
    const only = tenantId ? Prisma.sql`AND x.tenant_id = ${tenantId}::uuid` : Prisma.empty;
    const firstDay = r.start.toISOString().slice(0, 10);
    const lastDay = new Date(r.end.getTime() - 86_400_000).toISOString().slice(0, 10);
    const voice = await this.platform.db.$queryRaw<Array<{ tenant_id: string; calls: number; seconds: bigint }>>`
      SELECT x.tenant_id, count(*)::int AS calls, coalesce(sum(x.duration_s), 0)::bigint AS seconds
        FROM report_call_facts x
       WHERE x.answered AND coalesce(x.answered_by, '') <> 'salon'
         AND x.created_at >= ${r.start} AND x.created_at < ${r.end} ${only}
       GROUP BY x.tenant_id`;
    const msgs = await this.platform.db.$queryRaw<Array<{ tenant_id: string; charged: number; free: number }>>`
      SELECT x.tenant_id, count(*) FILTER (WHERE x.billable)::int AS charged, count(*) FILTER (WHERE NOT x.billable)::int AS free
        FROM wa_message_costs x
       WHERE x.at >= ${r.start} AND x.at < ${r.end} ${only}
       GROUP BY x.tenant_id`;
    const charges = await this.platform.db.$queryRaw<Array<{ tenant_id: string; currency: string | null; amount: Prisma.Decimal }>>`
      SELECT x.tenant_id, x.currency, sum(x.cost) AS amount
        FROM wa_cost_days x
       WHERE x.day >= ${firstDay}::date AND x.day <= ${lastDay}::date ${only}
       GROUP BY x.tenant_id, x.currency`;
    const period = r.month.replace("-", "");
    const counters = await this.platform.db.$queryRaw<Array<{ tenant_id: string; metric: string; value: bigint; updated_at: Date }>>`
      SELECT x.tenant_id, x.metric, x.value, x.updated_at
        FROM usage_counters x
       WHERE x.period = ${period} AND x.metric IN ('aiMinutes', 'sms', 'whatsapp') ${only}`;
    // Per-salon maps (review fix: no find/filter per salon, which was quadratic in the number of salons).
    const group = <T extends { tenant_id: string }>(xs: T[]) => {
      const m = new Map<string, T[]>();
      for (const x of xs) m.set(x.tenant_id, [...(m.get(x.tenant_id) ?? []), x]);
      return m;
    };
    const voiceBy = new Map(voice.map((x) => [x.tenant_id, x]));
    const msgsBy = new Map(msgs.map((x) => [x.tenant_id, x]));
    const chargesBy = group(charges);
    const countersBy = group(counters);
    const billedOf = (id: string): BilledUsage | null => {
      const mine = countersBy.get(id) ?? [];
      if (!mine.length) return null;
      const v = (m: string) => Number(mine.find((c) => c.metric === m)?.value ?? 0);
      return { aiMinutes: v("aiMinutes"), sms: v("sms"), whatsapp: v("whatsapp"), countedAt: new Date(Math.max(...mine.map((c) => c.updated_at.getTime()))).toISOString() };
    };
    const billedIds = counters.filter((c) => c.value > 0n).map((c) => c.tenant_id);
    const ids = [...new Set([...voice, ...msgs, ...charges].map((x) => x.tenant_id).concat(billedIds))];
    if (!ids.length) return [];
    const tenants = new Map(
      (await this.platform.db.tenant.findMany({ where: { id: { in: ids } }, select: { id: true, name: true, slug: true, currency: true } })).map((t) => [t.id, t]),
    );
    const out = ids.map((id): UsageRow => {
      const v = voiceBy.get(id);
      const m = msgsBy.get(id);
      const seconds = Number(v?.seconds ?? 0);
      const t = tenants.get(id);
      return {
        month: r.month,
        tenant: { id, name: t?.name ?? "", slug: t?.slug ?? "", currency: t?.currency ?? "" },
        voice: { calls: v?.calls ?? 0, seconds, minutes: round1(seconds / 60) },
        whatsapp: {
          chargedMessages: m?.charged ?? 0,
          freeMessages: m?.free ?? 0,
          charges: (chargesBy.get(id) ?? [])
            .map((c) => ({ currency: c.currency, amount: round4(Number(c.amount)) }))
            .sort((a, b) => String(a.currency).localeCompare(String(b.currency))),
        },
        billed: billedOf(id),
      };
    });
    return out.sort((a, b) => compareUsage(sortKey(a), sortKey(b)));
  }
}

/** The usage list's order: AI seconds (most first), charged messages (most first), salon name, salon id. */
type UsageKey = [seconds: number, charged: number, name: string, id: string];
const sortKey = (x: UsageRow): UsageKey => [x.voice.seconds, x.whatsapp.chargedMessages, x.tenant.name, x.tenant.id];
function compareUsage(a: UsageKey, b: UsageKey): number {
  return b[0] - a[0] || b[1] - a[1] || (a[2] < b[2] ? -1 : a[2] > b[2] ? 1 : 0) || (a[3] < b[3] ? -1 : a[3] > b[3] ? 1 : 0);
}
const encodeUsageCursor = (k: UsageKey) => Buffer.from(JSON.stringify(k)).toString("base64url");
function decodeUsageCursor(c: string): UsageKey {
  try {
    const k = JSON.parse(Buffer.from(c, "base64url").toString()) as unknown;
    if (Array.isArray(k) && k.length === 4 && Number.isFinite(k[0]) && Number.isFinite(k[1]) && typeof k[2] === "string" && typeof k[3] === "string" && /^[0-9a-f-]{36}$/.test(k[3])) return k as UsageKey;
  } catch {
    // fall through
  }
  throw new BadRequestException({ code: "VALIDATION_ERROR", message: "This page link isn't valid", fields: { cursor: ["This page link isn't valid"] } });
}
