// What the salon's WhatsApp messages cost (PLAN.md §2I "cost tracking"; review log #71). Two sources, both Meta's:
// - each message's pricing, from the status webhook (statuses[].pricing, recorded by WaInboundService.status in
//   wa_message_costs): its category and whether it is charged (pricing type "regular") or free;
// - what Meta actually charged, per UTC day, category and pricing type, in the account's currency, from the WABA's
//   pricing_analytics (…/whatsapp/business-management-api/analytics), read every hour for the last 3 days into
//   wa_cost_days. Rates differ by market and change; they are only in Meta's rate-card files, so none are kept here:
//   the money shown is what Meta reports.
import { Inject, Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from "@nestjs/common";
import { type PrismaClient, withTenant } from "@salon/db";
import { type WaCostCategory, waCostCategory, waPricingAnalytics } from "@salon/whatsapp";
import type { TenantAuth } from "../../common/auth-context";
import { RealtimeService } from "../../common/realtime.service";
import type { Env } from "../../env";
import { ENV, PRISMA } from "../../infra/infra.module";
import { type OpenQueue, openQueue } from "../../infra/queues";
import { ChannelsService } from "../channels/channels.service";
import { WhatsAppService } from "./whatsapp.service";

const QUEUE = "wa-costs";
const EVERY_MS = 60 * 60_000;
const DAY = 86_400_000;
/** Meta's numbers for a day can still change for a while; the last 3 UTC days are read again each hour. */
const SYNC_DAYS = 3;
const CATEGORIES: WaCostCategory[] = ["marketing", "utility", "authentication", "service"];

export interface WaCostsView {
  days: number;
  since: string;
  currency: string | null;
  syncedAt: string | null;
  categories: Array<{ category: WaCostCategory; sent: number; charged: number; free: number; cost: number }>;
  totalCost: number;
}

const round4 = (n: number) => Math.round(n * 10_000) / 10_000;

/**
 * Messages by category (charged or free) and what Meta charged, from wa_message_costs counts and wa_cost_days rows.
 * Shared by GET /whatsapp/costs and the WhatsApp report (GET /reports/whatsapp, Phase 15), so both count the same way:
 * a day row whose category we don't know isn't counted; the currency is that of the latest row Meta's numbers updated.
 */
export function tallyWaCosts(
  msgs: Array<{ category: WaCostCategory; billable: boolean; _count: { _all: number } }>,
  charges: Array<{ category: string; cost: unknown; currency: string | null; updatedAt: Date }>,
): Pick<WaCostsView, "currency" | "syncedAt" | "categories" | "totalCost"> {
  const by = new Map(CATEGORIES.map((c) => [c, { category: c, sent: 0, charged: 0, free: 0, cost: 0 }]));
  for (const m of msgs) {
    const row = by.get(m.category)!;
    row.sent += m._count._all;
    if (m.billable) row.charged += m._count._all;
    else row.free += m._count._all;
  }
  let currency: string | null = null;
  let syncedAt: Date | null = null;
  for (const c of charges) {
    const cat = waCostCategory(c.category);
    if (cat) by.get(cat)!.cost += Number(c.cost);
    if (!syncedAt || c.updatedAt > syncedAt) {
      syncedAt = c.updatedAt;
      currency = c.currency ?? currency;
    }
  }
  const categories = [...by.values()].map((x) => ({ ...x, cost: round4(x.cost) }));
  return {
    currency,
    syncedAt: syncedAt?.toISOString() ?? null,
    categories,
    totalCost: round4(categories.reduce((s, x) => s + x.cost, 0)),
  };
}

@Injectable()
export class WaCostsService implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger("WaCosts");
  private q?: OpenQueue<Record<string, never>>;
  /**
   * Aborted on shutdown. The hourly sync calls Meta once per connected salon, one after another; closing the queue waits
   * for the running job, so without this a shutdown (or a test harness closing) waited for every salon's call, each up to
   * the 10 s fetch limit. Aborting cancels the call in flight and the salons not reached yet; the next hourly run reads
   * the same 3 days again, so nothing is lost.
   */
  private readonly stopping = new AbortController();

  constructor(
    @Inject(ENV) private readonly env: Env,
    @Inject(PRISMA) private readonly prisma: PrismaClient,
    private readonly wa: WhatsAppService,
    private readonly channels: ChannelsService,
    private readonly realtime: RealtimeService,
  ) {}

  async onModuleInit() {
    this.q = openQueue<Record<string, never>>(this.env, QUEUE, () => this.syncAll().then(() => undefined), this.log);
    try {
      await this.q.queue.upsertJobScheduler("wa-costs-sync", { every: EVERY_MS }, { name: "sync", data: {} });
    } catch (err) {
      this.log.warn(`WhatsApp cost sync not scheduled: ${String(err)}`);
    }
  }

  async onModuleDestroy() {
    this.stopping.abort();
    await this.q?.close();
  }

  /** Every hour: each connected salon's charges from Meta. One salon failing doesn't stop the rest; shutting down does. */
  async syncAll(now = Date.now()): Promise<{ synced: number }> {
    const tenants = await this.prisma.$queryRaw<{ tenant_id: string }[]>`SELECT tenant_id FROM app_wa_cost_tenants()`;
    let synced = 0;
    for (const t of tenants) {
      if (this.stopping.signal.aborted) break;
      try {
        if (await this.sync(t.tenant_id, now)) synced++;
      } catch (err) {
        if (!this.stopping.signal.aborted) this.log.warn(`WhatsApp costs not read for ${t.tenant_id}: ${String(err)}`);
      }
    }
    return { synced };
  }

  /** One salon: Meta's daily charges for the last 3 UTC days, kept per day, category and pricing type. */
  async sync(tenantId: string, now = Date.now()): Promise<boolean> {
    const acct = await this.wa.account(tenantId);
    if (!acct) return false;
    const from = new Date(Math.floor(now / DAY) * DAY - (SYNC_DAYS - 1) * DAY);
    const stop = this.stopping.signal;
    const r = await waPricingAnalytics((url, init) => this.channels.fetch(url, { ...init, signal: init?.signal ? AbortSignal.any([init.signal, stop]) : stop }), acct.accessToken, acct.wabaId, from, new Date(now));
    // Several countries (or tiers) on one day and category add up.
    const rows = new Map<string, { day: string; category: string; pricingType: string; volume: number; cost: number }>();
    for (const p of r.points) {
      const key = `${p.day}|${p.category}|${p.pricingType}`;
      const had = rows.get(key);
      if (had) {
        had.volume += p.volume;
        had.cost += p.cost;
      } else rows.set(key, { ...p });
    }
    await withTenant(this.prisma, tenantId, async (tx) => {
      for (const x of rows.values()) {
        const day = new Date(`${x.day}T00:00:00Z`);
        const data = { volume: x.volume, cost: round4(x.cost), currency: r.currency };
        await tx.waCostDay.upsert({
          where: { tenantId_day_category_pricingType: { tenantId, day, category: x.category, pricingType: x.pricingType } },
          create: { tenantId, day, category: x.category, pricingType: x.pricingType, ...data },
          update: data,
        });
      }
    });
    if (rows.size) this.realtime.toTenant(tenantId, "settings.changed", { area: "channels" });
    return true;
  }

  /** GET /whatsapp/costs?days=30: messages by category (charged or free) and what Meta charged, over the last days. */
  async view(a: TenantAuth, days = 30, now = Date.now()): Promise<WaCostsView> {
    const since = new Date(now - days * DAY);
    const sinceDay = new Date(Math.floor(since.getTime() / DAY) * DAY);
    const { msgs, charges } = await withTenant(this.prisma, a.tenantId, async (tx) => ({
      msgs: await tx.waMessageCost.groupBy({ by: ["category", "billable"], where: { tenantId: a.tenantId, at: { gte: since } }, _count: { _all: true } }),
      charges: await tx.waCostDay.findMany({ where: { tenantId: a.tenantId, day: { gte: sinceDay } }, select: { category: true, cost: true, currency: true, updatedAt: true } }),
    }));
    return { days, since: since.toISOString(), ...tallyWaCosts(msgs, charges) };
  }
}
