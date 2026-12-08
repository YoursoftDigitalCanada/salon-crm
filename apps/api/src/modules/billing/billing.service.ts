// SaaS billing, the salon side (Phase 16, Dev A; PLAN.md §0 "SaaS billing", §2A "Plans, trials, dunning", §6 "Billing",
// §7 "Webhooks in"): the platform's plans, a salon's subscription on the platform's Stripe (Razorpay for India), plan
// changes, cancellation, add-on packs, invoices and the provider's webhooks. The salon's status (tenants.status) is
// what every other part of the app reads: AuthGuard answers 402 on writes while it is read_only and on everything but
// billing while it is suspended. The time-based steps (trial end, grace, suspension, the emails) are the worker's
// billing.dunning job (apps/worker/src/billing/dunning.ts).
import {
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  type OnModuleDestroy,
  type OnModuleInit,
} from "@nestjs/common";
import { type MetricUsage, type PrismaClient, type Tx, planUsage, tenantByBillingRef, withTenant, withUser } from "@salon/db";
import { ZodPipe } from "@salon/server-kit";
import {
  adminPlanCreateSchema,
  type AdminPlanCreateInput,
  adminPlanUpdateSchema,
  type AdminPlanUpdateInput,
  type BillingInterval,
  BILLING_INTERVALS,
  type BillingProviderName,
  BILLING_PROVIDERS,
  BILLING_SYNC_QUEUE,
  type BillingSyncJob,
  DUNNING,
  expectedQuantities,
  type PackMetric,
  type PlanFeatures,
  type PlanLimits,
  type PlanProviderIds,
  planFeaturesSchema,
  planLimitsSchema,
  planProviderIdsSchema,
  TRIAL_PLAN_CODE,
  yearlyPrice,
} from "@salon/shared";
import type { Redis } from "ioredis";
import { AuditService } from "../../common/audit.service";
import type { TenantAuth } from "../../common/auth-context";
import { MembershipCache } from "../../common/membership-cache";
import { RealtimeService } from "../../common/realtime.service";
import type { Env } from "../../env";
import { ENV, PRISMA, REDIS } from "../../infra/infra.module";
import { openQueue, type OpenQueue } from "../../infra/queues";
import { ReceiptPdf } from "../sales/receipt-pdf";
import type { ReceiptDoc, ReceiptLine, ReceiptRow } from "../sales/receipt";
import { FakeBilling } from "./fake";
import { badSignature, type BillingEvent, type BillingProvider, RazorpayBilling, StripeBilling } from "./providers";

/** The platform admin doing it (Phase 16, Dev B's super-admin panel): audited as the user. */
export interface BillingActor {
  userId: string;
  ip: string | null;
}

/** A provider price a plan used before a price change (plans.price_history): salons still paying it keep it. */
export interface PriceHistoryEntry {
  provider: BillingProviderName;
  interval: BillingInterval;
  priceId: string;
  /** The price it charged, major units ("39.00"), per unit (per location on a per-location plan). */
  amount: string;
  currency: string;
  /** When it stopped being the price for new checkouts. */
  until: string;
}

/** A plan as the super-admin panel sees it (BillingService.adminPlans / updatePlan / createPlan). */
export interface AdminPlanView extends PlanView {
  id: string;
  /** On sale (plans.is_public): an inactive plan is not offered, but salons on it keep it. */
  active: boolean;
  /** The yearly price was set by hand; false: it follows 10 × monthly. */
  yearlyPriceSet: boolean;
  providerPlanIds: PlanProviderIds;
  priceHistory: PriceHistoryEntry[];
  /** Live subscriptions on the plan, and how many of them pay an older price (grandfathered until they change plan). */
  subscriptions: { total: number; onCurrentPrice: number; grandfathered: number };
  /**
   * What can be added to the plan, for MRR: every add-on is a subscription item that renews each period (recurring:
   * true): extras per unit over the allowance, packs per pack bought. monthlyPrice null: not on sale (a pack not priced yet).
   */
  addOns: AddOnCatalogueEntry[];
}

export interface AddOnCatalogueEntry {
  metric: string;
  kind: "extra" | "pack";
  /** Units in one pack (packs only). */
  packSize: number | null;
  monthlyPrice: string | null;
  recurring: true;
}

/** A plan's add-on catalogue (AdminPlanView.addOns). */
export function addOnCatalogue(features: unknown): AddOnCatalogueEntry[] {
  const f = parseFeatures(features);
  const out: AddOnCatalogueEntry[] = [];
  for (const [metric, e] of Object.entries(f.extra)) if (e) out.push({ metric, kind: "extra", packSize: null, monthlyPrice: e.price.toFixed(2), recurring: true });
  for (const [metric, e] of Object.entries(f.packs)) if (e) out.push({ metric, kind: "pack", packSize: e.size, monthlyPrice: e.price === null ? null : e.price.toFixed(2), recurring: true });
  return out;
}

/** A salon's recurring amount per month (BillingService.recurringMonthly), major units as strings. */
export interface RecurringAmount {
  currency: string;
  interval: BillingInterval;
  plan: { code: string; amount: string; grandfathered: boolean };
  extras: { metric: string; quantity: number; unitPrice: string; monthly: string; recurring: true }[];
  total: string;
}

export interface PlanEditResult {
  plan: AdminPlanView;
  /** The provider prices made by this change (for new checkouts). */
  newPrices: { provider: BillingProviderName; interval: BillingInterval; priceId: string; amount: string }[];
}

export interface PlanView {
  code: string;
  name: string;
  currency: string;
  priceMonthly: string;
  priceYearly: string;
  limits: PlanLimits;
  features: PlanFeatures;
  sort: number;
}

export interface BillingSummary {
  tenantId: string;
  status: string;
  trialEndsAt: string | null;
  /** Days left in the trial, rounded up (0 once it has ended), while the salon is on trial; else null. */
  trialDaysLeft: number | null;
  provider: BillingProviderName;
  /** The plan whose limits apply now (the trial runs on the trial plan). */
  plan: PlanView | null;
  onTrialPlan: boolean;
  subscription: {
    status: string;
    interval: string;
    quantity: number;
    currentPeriodStart: string | null;
    currentPeriodEnd: string | null;
    cancelAtPeriodEnd: boolean;
    /** A downgrade waiting for the period's end. */
    pendingPlan: { code: string; name: string } | null;
    pendingInterval: string | null;
    /** What it pays per unit and interval: the price it was bought at, kept after a price change (grandfathered). */
    price: { amount: string; currency: string; grandfathered: boolean } | null;
  } | null;
  usage: MetricUsage[];
  addons: { metric: string; packs: number }[];
  dunning: {
    pastDueSince: string | null;
    /** Past due: when the salon becomes read-only. */
    readOnlyAt: string | null;
    restrictedSince: string | null;
    restrictedReason: string | null;
    /** Read-only for a failed payment: when the salon is suspended. */
    suspendsAt: string | null;
    suspendedSince: string | null;
    adminSuspended: boolean;
  };
  /** Second paid subscriptions, cancelled at the provider at once, to refund by hand (review item 10). */
  duplicates: { provider: string; subscriptionId: string | null; at: string | null }[];
}

type PlanRow = {
  id: string;
  code: string;
  name: string;
  priceMonthly: { toString(): string };
  priceYearly: { toString(): string };
  currency: string;
  limits: unknown;
  features: unknown;
  providerPlanIds: unknown;
  isPublic: boolean;
  sort: number;
  yearlyPriceSet?: boolean;
  priceHistory?: unknown;
};

const DAY = 86_400_000;
/** What applying one webhook leaves to do after its commit. */
type ApplyContext = { sync: boolean; cancel: { provider: BillingProviderName; subscriptionId: string }[] };
const LIVE = { not: "cancelled" as const };
const conflict = (code: string, message: string, details?: Record<string, unknown>) => new ConflictException({ code, message, ...(details ? { details } : {}) });
const notFound = (code: string, message: string) => new NotFoundException({ code, message });
const minor = (v: { toString(): string } | number, qty = 1) => Math.round(Number(v.toString()) * 100) * qty;
const major = (cents: number) => (cents / 100).toFixed(2);
const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);

export const parseLimits = (v: unknown): PlanLimits => planLimitsSchema.catch({}).parse(v ?? {});
export const parseFeatures = (v: unknown): PlanFeatures =>
  planFeaturesSchema.catch({ ai: false, perLocation: false, extra: {}, packs: {} }).parse(v ?? {});
const parseIds = (v: unknown): PlanProviderIds => planProviderIdsSchema.catch({}).parse(v ?? {});
const parseHistory = (v: unknown): PriceHistoryEntry[] =>
  (Array.isArray(v) ? v : []).filter(
    (e): e is PriceHistoryEntry =>
      !!e && typeof e === "object" && typeof e.priceId === "string" && typeof e.amount === "string" && (BILLING_PROVIDERS as readonly string[]).includes(e.provider) && (BILLING_INTERVALS as readonly string[]).includes(e.interval),
  );

export function planView(p: PlanRow): PlanView {
  return {
    code: p.code,
    name: p.name,
    currency: p.currency,
    priceMonthly: Number(p.priceMonthly.toString()).toFixed(2),
    priceYearly: Number(p.priceYearly.toString()).toFixed(2),
    limits: parseLimits(p.limits),
    features: parseFeatures(p.features),
    sort: p.sort,
  };
}

/**
 * Where a plan would leave the salon over its limits now: staff and branches it has (unless the plan bills extras),
 * and phone numbers (× branches on a per-location plan). The monthly allowances aren't checked: they start again.
 */
export function overLimits(plan: { limits: unknown; features: unknown }, usage: MetricUsage[]): { metric: string; used: number; limit: number }[] {
  const limits = parseLimits(plan.limits);
  const f = parseFeatures(plan.features);
  const used = (m: string) => usage.find((u) => u.metric === m)?.used ?? 0;
  const branches = Math.max(1, used("branches"));
  const out: { metric: string; used: number; limit: number }[] = [];
  for (const metric of ["staff", "branches", "phoneNumbers"] as const) {
    const base = limits[metric];
    if (base === null || base === undefined) continue;
    if ((metric === "staff" || metric === "phoneNumbers") && f.extra[metric]) continue;
    const limit = metric === "phoneNumbers" && f.perLocation ? base * branches : base;
    if (used(metric) > limit) out.push({ metric, used: used(metric), limit });
  }
  return out;
}

/** India → Razorpay; everyone else → Stripe (PLAN.md §0). A salon keeps the provider it first paid with. */
export const providerForCountry = (country: string): BillingProviderName => (country.toUpperCase() === "IN" ? "razorpay" : "stripe");

@Injectable()
export class BillingService implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger("Billing");
  private readonly adapters: Record<BillingProviderName, BillingProvider>;
  private syncQ?: OpenQueue<BillingSyncJob>;
  /** The webhook secrets the stand-in signs with when none are set (fake mode only). */
  static readonly FAKE_SECRETS = { stripe: "whsec_fakeLocalBilling0000", razorpay: "fake_local_billing_secret" } as const;

  constructor(
    @Inject(PRISMA) private readonly prisma: PrismaClient,
    @Inject(ENV) private readonly env: Env,
    @Inject(REDIS) private readonly redis: Redis,
    private readonly audit: AuditService,
    private readonly realtime: RealtimeService,
    private readonly memberships: MembershipCache,
    private readonly pdf: ReceiptPdf,
  ) {
    const fake = env.BILLING_MODE === "fake";
    const secrets = {
      stripe: env.BILLING_STRIPE_WEBHOOK_SECRET ?? (fake ? BillingService.FAKE_SECRETS.stripe : ""),
      razorpay: env.BILLING_RAZORPAY_WEBHOOK_SECRET ?? (fake ? BillingService.FAKE_SECRETS.razorpay : ""),
    };
    const real = {
      stripe: new StripeBilling({ secretKey: env.BILLING_STRIPE_SECRET_KEY ?? "", webhookSecret: secrets.stripe }),
      razorpay: new RazorpayBilling({ keyId: env.BILLING_RAZORPAY_KEY_ID ?? "", keySecret: env.BILLING_RAZORPAY_KEY_SECRET ?? "", webhookSecret: secrets.razorpay }),
    };
    if (fake) {
      const page = (id: string) => `${env.API_PUBLIC_URL.replace(/\/$/, "")}/api/v1/dev/billing/${id}`;
      const make = (p: BillingProviderName) => {
        const f = new FakeBilling(real[p], redis, secrets[p], page);
        f.deliver = (provider, body, headers) => this.webhook(provider, body, headers);
        return f;
      };
      this.adapters = { stripe: make("stripe"), razorpay: make("razorpay") };
    } else this.adapters = real;
  }

  /** Review item 17: the worker's hourly run queues a re-sync when a salon's quantities differ from what was pushed. */
  onModuleInit() {
    this.syncQ = openQueue<BillingSyncJob>(this.env, BILLING_SYNC_QUEUE, async (d) => {
      this.log.log(`billing items re-synced for ${d.tenantId} (the hourly check found them out of date)`);
      await this.syncItems(d.tenantId);
    }, this.log);
  }

  async onModuleDestroy() {
    await this.syncQ?.close();
  }

  get fake() {
    return this.env.BILLING_MODE === "fake";
  }

  /**
   * Phase 17 review (item 17): a purged salon's subscription ends at its provider at once (the salon's tenant jobs; in
   * fake mode the stand-in reports it back as a webhook, as a cancel would). A failure is thrown: the purge retries.
   */
  async cancelForPurge(provider: string, subscriptionId: string): Promise<void> {
    if (provider !== "stripe" && provider !== "razorpay") throw new Error(`unknown billing provider ${provider}`);
    await this.adapters[provider].cancelNow(subscriptionId);
  }

  /** The stand-in for a provider (fake mode), for /dev/billing. */
  fakeFor(provider: BillingProviderName): FakeBilling | null {
    const a = this.adapters[provider];
    return a instanceof FakeBilling ? a : null;
  }

  webhookSecret(provider: BillingProviderName) {
    return provider === "stripe"
      ? this.env.BILLING_STRIPE_WEBHOOK_SECRET ?? (this.fake ? BillingService.FAKE_SECRETS.stripe : "")
      : this.env.BILLING_RAZORPAY_WEBHOOK_SECRET ?? (this.fake ? BillingService.FAKE_SECRETS.razorpay : "");
  }

  /* ------------------------------------------------------------ plans */

  private async plansFor(tx: Tx, currency: string): Promise<PlanRow[]> {
    const own = await tx.plan.findMany({ where: { isPublic: true, currency }, orderBy: [{ sort: "asc" }, { priceMonthly: "asc" }] });
    // No plans priced in the salon's currency yet (only CAD is seeded): the CAD plans (to be confirmed per market).
    return own.length ? own : tx.plan.findMany({ where: { isPublic: true, currency: "CAD" }, orderBy: [{ sort: "asc" }, { priceMonthly: "asc" }] });
  }

  private async planByCode(tx: Tx, code: string): Promise<PlanRow | null> {
    return tx.plan.findUnique({ where: { code } });
  }

  private async trialPlan(tx: Tx): Promise<PlanRow | null> {
    return this.planByCode(tx, TRIAL_PLAN_CODE);
  }

  /** GET /billing/plans: what the salon can buy, in its currency. */
  async plans(a: TenantAuth) {
    return withTenant(this.prisma, a.tenantId, async (tx) => {
      const t = await tx.tenant.findUniqueOrThrow({ where: { id: a.tenantId }, select: { currency: true } });
      return { data: (await this.plansFor(tx, t.currency)).map(planView) };
    });
  }

  /**
   * The provider's id for a plan's price (or an add-on's), per interval. In fake mode a stand-in id when none is set;
   * live, a missing one means the platform owner hasn't made it in the provider's dashboard yet (409).
   */
  priceId(plan: PlanRow, provider: BillingProviderName, interval: BillingInterval, addon?: string): string {
    const ids = parseIds(plan.providerPlanIds);
    const set = provider === "stripe" ? (addon ? ids.stripe?.addons?.[addon as PackMetric]?.[interval] : ids.stripe?.[interval]) : addon ? undefined : ids.razorpay?.[interval];
    if (set) return set;
    if (this.fake) return `${provider === "stripe" ? "price" : "plan"}_fake_${plan.code}${addon ? `_${addon}` : ""}_${interval}`;
    throw conflict("PLAN_NOT_AVAILABLE", `The ${plan.name} plan can't be bought ${interval === "year" ? "yearly" : "monthly"} yet`);
  }

  private async planForPrice(tx: Tx, provider: BillingProviderName, priceId: string | null, code: string | null): Promise<PlanRow | null> {
    if (code) {
      const p = await this.planByCode(tx, code);
      if (p) return p;
    }
    if (!priceId) return null;
    const plans = await tx.plan.findMany();
    // A price a plan used before a price change (salons bought at it keep it).
    for (const p of plans) if (parseHistory(p.priceHistory).some((h) => h.provider === provider && h.priceId === priceId)) return p;
    for (const p of plans) {
      for (const i of ["month", "year"] as const) {
        try {
          if (this.priceId(p, provider, i) === priceId) return p;
        } catch {
          /* not sold on that interval */
        }
      }
    }
    return null;
  }

  /* ------------------------------------------------------------ summary */

  private async liveSub(tx: Tx, tenantId: string) {
    return tx.subscription.findFirst({ where: { tenantId, status: LIVE }, orderBy: { createdAt: "desc" } });
  }

  private async summaryIn(tx: Tx, tenantId: string, now = new Date()): Promise<BillingSummary> {
    const t = await tx.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { status: true, trialEndsAt: true, planId: true, country: true } });
    const [sub, tb, addons, usage, duplicates] = await Promise.all([
      this.liveSub(tx, tenantId),
      tx.tenantBilling.findUnique({ where: { tenantId } }),
      tx.billingAddon.findMany({ where: { tenantId, packs: { gt: 0 } }, orderBy: { metric: "asc" } }),
      planUsage(tx, tenantId, now),
      tx.subscription.findMany({ where: { tenantId, duplicateAt: { not: null } }, orderBy: { duplicateAt: "desc" }, take: 20, select: { provider: true, providerSubscriptionId: true, duplicateAt: true } }),
    ]);
    const plan = t.planId ? await tx.plan.findUnique({ where: { id: t.planId } }) : await this.trialPlan(tx);
    const pending = sub?.pendingPlanId ? await tx.plan.findUnique({ where: { id: sub.pendingPlanId }, select: { code: true, name: true } }) : null;
    const restricted = t.status === "read_only" ? tb?.restrictedSince ?? null : null;
    return {
      tenantId,
      status: t.status,
      trialEndsAt: iso(t.trialEndsAt),
      trialDaysLeft: t.status === "trial" && t.trialEndsAt ? Math.max(0, Math.ceil((t.trialEndsAt.getTime() - now.getTime()) / DAY)) : null,
      provider: (tb?.provider as BillingProviderName | null) ?? providerForCountry(t.country),
      plan: plan ? planView(plan) : null,
      onTrialPlan: !t.planId,
      subscription: sub
        ? {
            status: sub.status,
            interval: sub.interval,
            quantity: sub.quantity,
            currentPeriodStart: iso(sub.currentPeriodStart),
            currentPeriodEnd: iso(sub.currentPeriodEnd),
            cancelAtPeriodEnd: sub.cancelAtPeriodEnd,
            pendingPlan: pending,
            pendingInterval: sub.pendingInterval,
            price: await this.subPrice(tx, sub, plan),
          }
        : null,
      usage,
      addons: addons.map((x) => ({ metric: x.metric, packs: x.packs })),
      dunning: {
        pastDueSince: t.status === "past_due" ? iso(tb?.pastDueSince) : null,
        readOnlyAt: t.status === "past_due" && tb?.pastDueSince ? iso(new Date(tb.pastDueSince.getTime() + DUNNING.graceDays * DAY)) : null,
        restrictedSince: iso(restricted),
        restrictedReason: t.status === "read_only" ? tb?.restrictedReason ?? null : null,
        // Day 14 from the first failed payment (review item 11), as the worker counts it.
        suspendsAt: restricted && tb?.restrictedReason === "payment_failed" ? iso(new Date(Math.max((tb.pastDueSince ?? restricted).getTime() + DUNNING.suspendAfterDays * DAY, restricted.getTime() + DUNNING.suspendSoonDays * DAY))) : null,
        suspendedSince: t.status === "suspended" ? iso(tb?.suspendedSince) : null,
        adminSuspended: !!tb?.adminSuspendedAt,
      },
      duplicates: duplicates.map((d) => ({ provider: d.provider, subscriptionId: d.providerSubscriptionId, at: iso(d.duplicateAt) })),
    };
  }

  private async subPrice(tx: Tx, sub: { planId: string | null; provider: string; interval: string; providerPriceId: string | null }, tenantPlan: PlanRow | null) {
    const plan = sub.planId && sub.planId !== tenantPlan?.id ? await tx.plan.findUnique({ where: { id: sub.planId } }) : sub.planId ? tenantPlan : null;
    if (!plan) return null;
    const p = this.paidPrice(plan, sub.provider as BillingProviderName, sub.interval === "year" ? "year" : "month", sub.providerPriceId);
    return { amount: p.amount.toFixed(2), currency: plan.currency, grandfathered: p.grandfathered };
  }

  /** GET /billing/subscription */
  summary(a: TenantAuth): Promise<BillingSummary> {
    return withTenant(this.prisma, a.tenantId, (tx) => this.summaryIn(tx, a.tenantId), { userId: a.userId });
  }

  /** The super-admin panel's read (Dev B): plan, status, trial, subscription, usage meters. */
  summaryFor(tenantId: string): Promise<BillingSummary> {
    return withTenant(this.prisma, tenantId, (tx) => this.summaryIn(tx, tenantId));
  }

  /* ------------------------------------------------------------ checkout */

  /** What the subscription should carry, by metric (shared with the worker's hourly check, review item 17). */
  private async expected(tx: Tx, tenantId: string, plan: PlanRow, provider: BillingProviderName) {
    const usage = await planUsage(tx, tenantId);
    const packs = await tx.billingAddon.findMany({ where: { tenantId }, select: { metric: true, packs: true } });
    return expectedQuantities(plan, (m) => usage.find((u) => u.metric === m)?.used ?? 0, packs, provider);
  }

  /**
   * The add-on items the subscription should carry: extra staff / numbers over the plan, and packs bought (review item
   * 6): none for Razorpay (it has no add-on items); a price id looked up only for an item that is there. An item at 0
   * is sent only when its price is known (it may be on the subscription and must be removed); one not priced yet can't be.
   */
  private async items(tx: Tx, tenantId: string, plan: PlanRow, provider: BillingProviderName, interval: BillingInterval) {
    const want = await this.expected(tx, tenantId, plan, provider);
    const out: { priceId: string; quantity: number }[] = [];
    const add = (metric: string, quantity: number) => {
      if (quantity > 0) out.push({ priceId: this.priceId(plan, provider, interval, metric), quantity });
      else {
        const known = this.knownPriceId(plan, provider, interval, metric);
        if (known) out.push({ priceId: known, quantity: 0 });
      }
    };
    for (const [m, q] of Object.entries(want.extras)) add(m, q ?? 0);
    for (const [m, q] of Object.entries(want.packs)) add(m, q ?? 0);
    return { items: out, quantity: want.quantity, synced: { quantity: want.quantity, ...want.extras, ...want.packs } as Record<string, number> };
  }

  /** The subscription's quantity alone (locations on a per-location plan): no price ids needed (checkout, plan changes). */
  private async quantity(tx: Tx, tenantId: string, plan: PlanRow, provider: BillingProviderName) {
    return (await this.expected(tx, tenantId, plan, provider)).quantity;
  }

  /** A price id only if one is set (or stand-in, fake mode); null instead of 409. */
  private knownPriceId(plan: PlanRow, provider: BillingProviderName, interval: BillingInterval, addon?: string): string | null {
    try {
      return this.priceId(plan, provider, interval, addon);
    } catch {
      return null;
    }
  }

  private async ownerEmail(tx: Tx, tenantId: string, userId?: string) {
    const m =
      (userId ? await tx.membership.findFirst({ where: { tenantId, userId, status: "active" }, select: { user: { select: { email: true } } } }) : null) ??
      (await tx.membership.findFirst({ where: { tenantId, status: "active", role: "owner" }, orderBy: { createdAt: "asc" }, select: { user: { select: { email: true } } } }));
    return m?.user.email ?? "";
  }

  /** POST /billing/checkout: the provider's page that starts the subscription (and takes the card / mandate). */
  async checkout(a: TenantAuth, input: { planCode: string; interval: BillingInterval }) {
    const prep = await withTenant(
      this.prisma,
      a.tenantId,
      async (tx) => {
        const t = await tx.tenant.findUniqueOrThrow({ where: { id: a.tenantId }, select: { name: true, country: true, currency: true } });
        const tb = await tx.tenantBilling.findUnique({ where: { tenantId: a.tenantId } });
        if (tb?.adminSuspendedAt) throw new ForbiddenException({ code: "ADMIN_SUSPENDED", message: "This salon was suspended by the platform: contact support" });
        const live = await this.liveSub(tx, a.tenantId);
        // Past due (review item 3): the way out is paying the open invoice, on the provider's portal.
        if (live?.status === "past_due") return { pastDue: live };
        if (live) throw conflict("HAS_SUBSCRIPTION", "This salon already has a subscription: change its plan instead");
        const plan = (await this.plansFor(tx, t.currency)).find((p) => p.code === input.planCode);
        if (!plan) throw notFound("PLAN_NOT_FOUND", "No such plan");
        const over = overLimits(plan, await planUsage(tx, a.tenantId));
        if (over.length) throw conflict("PLAN_TOO_SMALL", `The ${plan.name} plan is smaller than what this salon uses now`, { over });
        const provider = (tb?.provider as BillingProviderName | null) ?? providerForCountry(t.country);
        const quantity = await this.quantity(tx, a.tenantId, plan, provider);
        return { t, tb, plan, provider, quantity, email: await this.ownerEmail(tx, a.tenantId, a.userId) };
      },
      { userId: a.userId },
    );
    if ("pastDue" in prep) {
      const p = await this.portal(a);
      if (!p.url) throw conflict("PAST_DUE", "Pay the open invoice before choosing a plan: contact support to pay it");
      return { url: p.url, portal: true };
    }
    const adapter = this.adapters[prep.provider];
    let customerId = prep.tb?.provider === prep.provider ? prep.tb.providerCustomerId : null;
    if (!customerId) {
      customerId = (await adapter.createCustomer({ tenantId: a.tenantId, email: prep.email, name: prep.t.name })).id;
      await withTenant(this.prisma, a.tenantId, (tx) =>
        tx.tenantBilling.upsert({
          where: { tenantId: a.tenantId },
          create: { tenantId: a.tenantId, provider: prep.provider, providerCustomerId: customerId },
          update: { provider: prep.provider, providerCustomerId: customerId },
        }),
      );
    }
    const web = this.env.WEB_URL.replace(/\/$/, "");
    const price = input.interval === "year" ? prep.plan.priceYearly : prep.plan.priceMonthly;
    const session = await adapter.createCheckout({
      tenantId: a.tenantId,
      customerId,
      priceId: this.priceId(prep.plan, prep.provider, input.interval),
      quantity: prep.quantity,
      planCode: prep.plan.code,
      interval: input.interval,
      successUrl: `${web}/settings/billing?checkout=success`,
      cancelUrl: `${web}/settings/billing?checkout=cancelled`,
      amount: minor(price, prep.quantity),
      currency: prep.plan.currency,
      // One session per salon, plan and minute: a double click opens the same checkout.
      key: `billing-checkout-${a.tenantId}-${prep.plan.code}-${input.interval}-${Math.floor(Date.now() / 60_000)}`,
    });
    // The subscription the checkout made (Razorpay): its webhooks find the salon by it (review item 5). The newest 5.
    if (session.subscriptionId)
      await withTenant(this.prisma, a.tenantId, (tx) =>
        tx.$executeRaw`UPDATE tenant_billing SET pending_subscription_ids = (ARRAY[${session.subscriptionId}::text] || array_remove(pending_subscription_ids, ${session.subscriptionId}::text))[1:5], updated_at = now()
                        WHERE tenant_id = ${a.tenantId}::uuid`,
      );
    await this.audit.record({ tenantId: a.tenantId, userId: a.userId, action: "billing.checkout_started", entity: "tenant", entityId: a.tenantId, diff: { plan: prep.plan.code, interval: input.interval, provider: prep.provider }, ip: a.ip });
    return { url: session.url };
  }

  /**
   * POST /billing/portal (review item 3): the provider's page where the owner pays an open invoice and changes the card,
   * in every state (past due, read-only, suspended). url null: the provider has none (Razorpay): the Billing page shows
   * the open invoices instead.
   */
  async portal(a: TenantAuth): Promise<{ url: string | null; provider: BillingProviderName }> {
    const r = await withTenant(
      this.prisma,
      a.tenantId,
      async (tx) => {
        const t = await tx.tenant.findUniqueOrThrow({ where: { id: a.tenantId }, select: { country: true } });
        const tb = await tx.tenantBilling.findUnique({ where: { tenantId: a.tenantId } });
        const sub = await this.liveSub(tx, a.tenantId);
        const provider = (sub?.provider as BillingProviderName | undefined) ?? (tb?.provider as BillingProviderName | null) ?? providerForCountry(t.country);
        return { provider, customerId: sub?.providerCustomerId ?? (tb?.provider === provider ? tb.providerCustomerId : null), subscriptionId: sub?.providerSubscriptionId ?? null };
      },
      { userId: a.userId },
    );
    if (!r.customerId && !r.subscriptionId) throw conflict("NO_SUBSCRIPTION", "This salon has no subscription yet: choose a plan to start one");
    const p = await this.adapters[r.provider].portal({ customerId: r.customerId, subscriptionId: r.subscriptionId, returnUrl: `${this.env.WEB_URL.replace(/\/$/, "")}/settings/billing` });
    await this.audit.record({ tenantId: a.tenantId, userId: a.userId, action: "billing.portal_opened", entity: "tenant", entityId: a.tenantId, diff: { provider: r.provider, available: !!p.url }, ip: a.ip });
    return { url: p.url, provider: r.provider };
  }

  /* ------------------------------------------------------------ plan changes */

  /** POST /billing/change-plan */
  changePlan(a: TenantAuth, input: { planCode: string; interval?: BillingInterval }): Promise<BillingSummary> {
    return this.changeCore(a.tenantId, input, { userId: a.userId, ip: a.ip }, "billing.plan_changed", false);
  }

  /**
   * Super-admin (Dev B): with a live subscription, the owner's change (upgrade now, downgrade at the period's end, 409
   * PLAN_TOO_SMALL below usage); with none (trial, comped), tenants.plan_id at once, the status unchanged.
   */
  async changePlanAsAdmin(tenantId: string, input: { planCode: string; interval?: "month" | "year" }, actor: BillingActor): Promise<BillingSummary> {
    const sub = await withTenant(this.prisma, tenantId, (tx) => this.liveSub(tx, tenantId));
    if (sub) return this.changeCore(tenantId, input, actor, "admin.billing.plan_changed", true);
    await withTenant(
      this.prisma,
      tenantId,
      async (tx) => {
        const plan = await this.planByCode(tx, input.planCode);
        if (!plan) throw notFound("PLAN_NOT_FOUND", "No such plan");
        const before = await tx.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { planId: true } });
        await tx.tenant.update({ where: { id: tenantId }, data: { planId: plan.id } });
        await this.audit.write(tx, { tenantId, userId: actor.userId, action: "admin.billing.plan_changed", entity: "tenant", entityId: tenantId, diff: { planId: { from: before.planId, to: plan.id }, plan: plan.code }, ip: actor.ip });
      },
      { userId: actor.userId },
    );
    await this.changed(tenantId);
    return this.summaryFor(tenantId);
  }

  private async changeCore(tenantId: string, input: { planCode: string; interval?: BillingInterval }, actor: BillingActor, action: string, admin: boolean): Promise<BillingSummary> {
    const prep = await withTenant(
      this.prisma,
      tenantId,
      async (tx) => {
        const sub = await this.liveSub(tx, tenantId);
        if (!sub || !sub.providerSubscriptionId) throw conflict("NO_SUBSCRIPTION", "This salon has no subscription yet: choose a plan to start one");
        if (sub.status === "past_due") throw conflict("PAST_DUE", "Pay the open invoice before changing the plan");
        if (sub.cancelAtPeriodEnd) throw conflict("CANCELLING", "The subscription ends at the period's end: resume it before changing the plan");
        const t = await tx.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { currency: true } });
        const plan = admin ? await this.planByCode(tx, input.planCode) : (await this.plansFor(tx, t.currency)).find((p) => p.code === input.planCode);
        if (!plan) throw notFound("PLAN_NOT_FOUND", "No such plan");
        const current = sub.planId ? await tx.plan.findUnique({ where: { id: sub.planId } }) : null;
        const fromInterval = sub.interval as BillingInterval;
        const interval = input.interval ?? fromInterval;
        if (current?.id === plan.id && interval === fromInterval && !sub.pendingPlanId) throw conflict("SAME_PLAN", "This salon is already on that plan");
        // Stripe starts a new period at once when the interval changes; a yearly period already paid isn't given up
        // for a monthly one before it renews (to be confirmed: a schedule at the period's end).
        if (fromInterval === "year" && interval === "month") throw conflict("YEARLY_LOCKED", "A yearly subscription can switch to monthly only after it renews: cancel it and choose monthly then");
        const over = overLimits(plan, await planUsage(tx, tenantId));
        if (over.length) throw conflict("PLAN_TOO_SMALL", `The ${plan.name} plan is smaller than what this salon uses now`, { over });
        const back = current?.id === plan.id && interval === fromInterval; // undoing a waiting downgrade
        const upgrade = !back && (!current || Number(plan.priceMonthly.toString()) > Number(current.priceMonthly.toString()) || interval !== fromInterval);
        const tb = await tx.tenantBilling.findUnique({ where: { tenantId } });
        const provider = (sub.provider as BillingProviderName) ?? tb?.provider ?? "stripe";
        const quantity = await this.quantity(tx, tenantId, plan, provider);
        // The salon's row first, the provider second (its webhooks, sent at once by the stand-in, then find it).
        const before = { planId: sub.planId, pendingPlanId: sub.pendingPlanId, pendingInterval: sub.pendingInterval, interval: sub.interval, pendingFromPriceId: sub.pendingFromPriceId };
        if (upgrade) {
          await tx.subscription.update({ where: { id: sub.id }, data: { planId: plan.id, interval, pendingPlanId: null, pendingInterval: null, pendingFromPriceId: null } });
          await tx.tenant.update({ where: { id: tenantId }, data: { planId: plan.id } });
        } else if (back) {
          await tx.subscription.update({ where: { id: sub.id }, data: { pendingPlanId: null, pendingInterval: null, pendingFromPriceId: null } });
        } else {
          // Review item 15: the price the subscription paid before this downgrade, sent back if it is undone.
          await tx.subscription.update({ where: { id: sub.id }, data: { pendingPlanId: plan.id, pendingInterval: interval, pendingFromPriceId: sub.pendingFromPriceId ?? sub.providerPriceId } });
        }
        return { sub, plan, current, provider, quantity, interval, upgrade, back, before, currentPriceId: sub.providerPriceId };
      },
      { userId: actor.userId },
    );
    const price = prep.interval === "year" ? prep.plan.priceYearly : prep.plan.priceMonthly;
    const revert = () =>
      withTenant(this.prisma, tenantId, async (tx) => {
        await tx.subscription.update({ where: { id: prep.sub.id }, data: prep.before });
        if (prep.upgrade) await tx.tenant.update({ where: { id: tenantId }, data: { planId: prep.before.planId } });
      });
    let r: { applied: boolean };
    try {
      r = await this.adapters[prep.provider].changePlan({
        subscriptionId: prep.sub.providerSubscriptionId!,
        currentPriceId: prep.currentPriceId,
        // Undoing a downgrade puts back the price paid before it (a grandfathered one too), not today's price.
        priceId: prep.back && prep.sub.pendingFromPriceId ? prep.sub.pendingFromPriceId : this.priceId(prep.plan, prep.provider, prep.interval),
        quantity: prep.quantity,
        planCode: prep.plan.code,
        interval: prep.interval,
        // An undo, as the downgrade itself, isn't charged now (proration none).
        when: prep.upgrade ? "now" : "period_end",
        amount: minor(price, prep.quantity),
        currency: prep.plan.currency,
      });
    } catch (err) {
      // The provider said no: the salon keeps what it had.
      await revert();
      throw err;
    }
    if (!r.applied) {
      // Review item 14: the upgrade's payment didn't go through (Stripe kept the subscription as it was).
      await revert();
      throw conflict("PAYMENT_DECLINED", "The card was declined, so the plan wasn't changed: update the card and try again");
    }
    // Audited once the provider has done it (review item 14).
    await withTenant(
      this.prisma,
      tenantId,
      (tx) =>
        this.audit.write(tx, {
          tenantId,
          userId: actor.userId,
          action,
          entity: "tenant",
          entityId: tenantId,
          diff: { from: prep.current?.code ?? null, to: prep.plan.code, interval: prep.interval, when: prep.upgrade ? "now" : prep.back ? "undo" : "period_end" },
          ip: actor.ip,
        }),
      { userId: actor.userId },
    );
    if (prep.upgrade) await this.syncItems(tenantId);
    await this.changed(tenantId);
    return this.summaryFor(tenantId);
  }

  /** POST /billing/cancel and /billing/resume: at the period's end; the salon keeps everything until then. */
  async setCancel(a: TenantAuth, cancel: boolean): Promise<BillingSummary> {
    const sub = await withTenant(this.prisma, a.tenantId, (tx) => this.liveSub(tx, a.tenantId), { userId: a.userId });
    if (!sub?.providerSubscriptionId) throw conflict("NO_SUBSCRIPTION", "This salon has no subscription");
    if (sub.cancelAtPeriodEnd === cancel) throw conflict(cancel ? "ALREADY_CANCELLING" : "NOT_CANCELLING", cancel ? "The subscription already ends at the period's end" : "The subscription isn't set to end");
    await this.adapters[sub.provider as BillingProviderName].setCancelAtPeriodEnd(sub.providerSubscriptionId, cancel);
    await withTenant(
      this.prisma,
      a.tenantId,
      async (tx) => {
        await tx.subscription.update({ where: { id: sub.id }, data: { cancelAtPeriodEnd: cancel } });
        await this.audit.write(tx, { tenantId: a.tenantId, userId: a.userId, action: cancel ? "billing.cancelled" : "billing.resumed", entity: "tenant", entityId: a.tenantId, diff: { atPeriodEnd: iso(sub.currentPeriodEnd) }, ip: a.ip });
      },
      { userId: a.userId },
    );
    await this.changed(a.tenantId);
    return this.summary(a);
  }

  /** PUT /billing/addons: packs of a monthly allowance, billed with the subscription from now (prorated). */
  async setAddons(a: TenantAuth, input: { metric: PackMetric; packs: number }): Promise<BillingSummary> {
    const prep = await withTenant(
      this.prisma,
      a.tenantId,
      async (tx) => {
        const sub = await this.liveSub(tx, a.tenantId);
        if (!sub?.providerSubscriptionId) throw conflict("NO_SUBSCRIPTION", "Add-ons are bought with a subscription: choose a plan first");
        // Review item 4: nothing is added to an unpaid subscription.
        if (sub.status === "past_due") throw conflict("PAST_DUE", "Pay the open invoice before changing add-ons");
        // Review item 6: Razorpay has no add-on items (said here, not left to the provider call).
        if (sub.provider === "razorpay" && input.packs > 0) throw conflict("PROVIDER_UNSUPPORTED", "Add-on packs can't be bought with Razorpay yet");
        const plan = sub.planId ? await tx.plan.findUnique({ where: { id: sub.planId } }) : null;
        const pack = plan ? parseFeatures(plan.features).packs[input.metric] : undefined;
        if (!plan || !pack || pack.price === null) throw conflict("PACK_NOT_FOR_SALE", "This plan has no packs of that for sale");
        const before = await tx.billingAddon.findUnique({ where: { tenantId_metric: { tenantId: a.tenantId, metric: input.metric } } });
        // Review item 9: the allowance this period is the most packs paid in it (a decrease counts from the next period).
        await tx.billingAddon.upsert({
          where: { tenantId_metric: { tenantId: a.tenantId, metric: input.metric } },
          create: { tenantId: a.tenantId, metric: input.metric, packs: input.packs, periodPacks: input.packs },
          update: { packs: input.packs, periodPacks: Math.max(before?.periodPacks ?? 0, input.packs) },
        });
        await this.audit.write(tx, { tenantId: a.tenantId, userId: a.userId, action: "billing.addons_changed", entity: "tenant", entityId: a.tenantId, diff: { metric: input.metric, packs: { from: before?.packs ?? 0, to: input.packs } }, ip: a.ip });
        return { before: before?.packs ?? 0, beforePeriod: before?.periodPacks ?? 0 };
      },
      { userId: a.userId },
    );
    try {
      await this.syncItems(a.tenantId, true);
    } catch (err) {
      await withTenant(this.prisma, a.tenantId, (tx) =>
        tx.billingAddon.update({ where: { tenantId_metric: { tenantId: a.tenantId, metric: input.metric } }, data: { packs: prep.before, periodPacks: prep.beforePeriod } }),
      );
      throw err;
    }
    await this.changed(a.tenantId);
    return this.summary(a);
  }

  /**
   * The subscription's quantities to the provider: branches on a per-location plan, extra staff and phone numbers over
   * the plan, packs. Called after a checkout, an upgrade and a change in what the salon has (staff, branches, numbers).
   */
  async syncItems(tenantId: string, strict = false): Promise<void> {
    try {
      const prep = await withTenant(this.prisma, tenantId, async (tx) => {
        const sub = await this.liveSub(tx, tenantId);
        if (!sub?.providerSubscriptionId || !sub.planId || sub.status === "incomplete") return null;
        // Review item 4: no quantity change on an unpaid subscription (the hourly check pushes it once it is paid).
        if (sub.status === "past_due") return null;
        const plan = await tx.plan.findUnique({ where: { id: sub.planId } });
        if (!plan) return null;
        const provider = sub.provider as BillingProviderName;
        const interval = sub.interval as BillingInterval;
        const { items, quantity, synced } = await this.items(tx, tenantId, plan, provider, interval);
        return { sub, provider, items, synced, plan: { priceId: sub.providerPriceId ?? this.priceId(plan, provider, interval), quantity } };
      });
      if (!prep) return;
      await this.adapters[prep.provider].syncAddons({ subscriptionId: prep.sub.providerSubscriptionId!, items: prep.items, plan: prep.plan });
      // What the provider now has (the worker's hourly check compares with it, review item 17).
      await withTenant(this.prisma, tenantId, (tx) => tx.subscription.updateMany({ where: { id: prep.sub.id }, data: { synced: prep.synced } }));
    } catch (err) {
      if (strict) throw err;
      this.log.warn(`billing items not synced for ${tenantId}: ${String(err)}`);
    }
  }

  /** The same, after the request that changed what the salon has (never fails it). */
  syncItemsLater(tenantId: string): void {
    void this.syncItems(tenantId).catch(() => undefined);
  }

  /* ------------------------------------------------------------ super-admin */

  /** Super-admin (Dev B): more trial days. Only without a live subscription (409 HAS_SUBSCRIPTION). */
  async extendTrial(tenantId: string, input: { days: number }, actor: BillingActor): Promise<BillingSummary> {
    await withTenant(
      this.prisma,
      tenantId,
      async (tx) => {
        await this.lock(tx, tenantId);
        if (await this.liveSub(tx, tenantId)) throw conflict("HAS_SUBSCRIPTION", "This salon pays for a subscription: there's no trial to extend");
        const t = await tx.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { status: true, trialEndsAt: true } });
        const tb = await tx.tenantBilling.findUnique({ where: { tenantId } });
        const now = new Date();
        const from = t.trialEndsAt && t.trialEndsAt > now ? t.trialEndsAt : now;
        const trialEndsAt = new Date(from.getTime() + input.days * DAY);
        // Back to the trial if billing had closed it (trial over, or the salon's earlier subscription ended); an
        // admin suspension stays (setStatus lifts it).
        const reopen = !tb?.adminSuspendedAt && (t.status === "read_only" || t.status === "suspended" || t.status === "trial");
        await tx.tenant.update({ where: { id: tenantId }, data: { trialEndsAt, ...(reopen ? { status: "trial" } : {}) } });
        if (reopen && tb) await tx.tenantBilling.update({ where: { tenantId }, data: { restrictedSince: null, restrictedReason: null, suspendedSince: null, pastDueSince: null } });
        // The trial reminders are sent again for the new end.
        await tx.billingNotice.deleteMany({ where: { tenantId, kind: { in: ["trial_ending", "trial_ended"] } } });
        await this.audit.write(tx, { tenantId, userId: actor.userId, action: "admin.billing.trial_extended", entity: "tenant", entityId: tenantId, diff: { days: input.days, trialEndsAt: { from: iso(t.trialEndsAt), to: trialEndsAt.toISOString() }, status: { from: t.status, to: reopen ? "trial" : t.status } }, ip: actor.ip });
      },
      { userId: actor.userId },
    );
    await this.changed(tenantId);
    return this.summaryFor(tenantId);
  }

  /**
   * Super-admin (Dev B): suspend (no billing event ever lifts it) or lift a suspension, putting back the status billing
   * gives. `cancelled` is never set here.
   */
  async setStatus(tenantId: string, input: { status: "active" | "suspended"; reason?: string }, actor: BillingActor): Promise<BillingSummary> {
    await withTenant(
      this.prisma,
      tenantId,
      async (tx) => {
        await this.lock(tx, tenantId);
        const t = await tx.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { status: true, trialEndsAt: true } });
        const now = new Date();
        let to: "trial" | "active" | "past_due" | "read_only" | "suspended";
        let graceFrom: Date | null = null;
        if (input.status === "suspended") {
          to = "suspended";
          await tx.tenantBilling.upsert({
            where: { tenantId },
            create: { tenantId, adminSuspendedAt: now, adminSuspendedReason: input.reason ?? null },
            update: { adminSuspendedAt: now, adminSuspendedReason: input.reason ?? null },
          });
        } else {
          const sub = await this.liveSub(tx, tenantId);
          const tb = await tx.tenantBilling.findUnique({ where: { tenantId } });
          if (sub && (sub.status === "active" || sub.status === "trialing")) to = "active";
          else if (sub && sub.status === "past_due") {
            // Review item 25: lifting a past-due salon starts its 7-day grace again from now (recorded in the audit row).
            to = t.status !== "past_due" && tb?.restrictedReason === "payment_failed" && tb.restrictedSince ? "read_only" : "past_due";
            if (to === "past_due") graceFrom = now;
          }
          else if (!sub && t.trialEndsAt && t.trialEndsAt > now) to = "trial";
          else to = "read_only";
          await tx.tenantBilling.upsert({
            where: { tenantId },
            create: { tenantId, ...(to === "read_only" ? { restrictedSince: now, restrictedReason: sub ? "payment_failed" : "trial_ended" } : {}), ...(graceFrom ? { pastDueSince: graceFrom } : {}) },
            update: {
              adminSuspendedAt: null,
              adminSuspendedReason: null,
              suspendedSince: null,
              ...(to === "read_only" && !tb?.restrictedSince ? { restrictedSince: now, restrictedReason: sub ? "payment_failed" : "trial_ended" } : {}),
              ...(graceFrom ? { pastDueSince: graceFrom, restrictedSince: null, restrictedReason: null } : {}),
            },
          });
        }
        await tx.tenant.update({ where: { id: tenantId }, data: { status: to } });
        await this.audit.write(tx, {
          tenantId,
          userId: actor.userId,
          action: "admin.billing.status_changed",
          entity: "tenant",
          entityId: tenantId,
          diff: { status: { from: t.status, to }, ...(graceFrom ? { graceRestartedAt: graceFrom.toISOString() } : {}), ...(input.reason ? { reason: input.reason } : {}) },
          ip: actor.ip,
        });
      },
      { userId: actor.userId },
    );
    await this.changed(tenantId);
    return this.summaryFor(tenantId);
  }

  /**
   * One billing change per salon at a time: webhooks, the super-admin's status and trial changes, and the worker's
   * dunning run take the same transaction lock (review items 1, 2).
   */
  private async lock(tx: Tx, tenantId: string) {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`${tenantId}:billing-dunning`}, 0))`;
  }

  /* ------------------------------------------------------------ plans (super-admin) */

  /** The providers a new price is made on: both in fake mode; live, those with keys (the other loses its id: 409 PLAN_NOT_AVAILABLE until set). */
  private priceProviders(): { make: BillingProviderName[]; drop: BillingProviderName[] } {
    if (this.fake) return { make: [...BILLING_PROVIDERS], drop: [] };
    const has = { stripe: !!this.env.BILLING_STRIPE_SECRET_KEY, razorpay: !!this.env.BILLING_RAZORPAY_KEY_ID && !!this.env.BILLING_RAZORPAY_KEY_SECRET };
    return { make: BILLING_PROVIDERS.filter((p) => has[p]), drop: BILLING_PROVIDERS.filter((p) => !has[p]) };
  }

  private currentPriceId(plan: PlanRow, provider: BillingProviderName, interval: BillingInterval): string | null {
    try {
      return this.priceId(plan, provider, interval);
    } catch {
      return null;
    }
  }

  private async adminView(plan: PlanRow): Promise<AdminPlanView> {
    const rows = await this.prisma.$queryRaw<{ provider: string; price_id: string | null; interval: string; n: number }[]>`SELECT * FROM app_plan_subscribers(${plan.id}::uuid)`;
    let total = 0;
    let current = 0;
    for (const r of rows) {
      total += r.n;
      const now = this.currentPriceId(plan, r.provider as BillingProviderName, r.interval as BillingInterval);
      // No price id stored on the subscription (it predates price tracking): it pays what the plan charges.
      if (!r.price_id || r.price_id === now) current += r.n;
    }
    return {
      ...planView(plan),
      id: plan.id,
      active: plan.isPublic,
      yearlyPriceSet: !!plan.yearlyPriceSet,
      providerPlanIds: parseIds(plan.providerPlanIds),
      priceHistory: parseHistory(plan.priceHistory),
      subscriptions: { total, onCurrentPrice: current, grandfathered: total - current },
      addOns: addOnCatalogue(plan.features),
    };
  }

  /** Super-admin: every plan, on sale or not, with how many salons pay it (and how many an older price). */
  async adminPlans(): Promise<AdminPlanView[]> {
    const plans = await this.prisma.plan.findMany({ orderBy: [{ sort: "asc" }, { priceMonthly: "asc" }] });
    const out: AdminPlanView[] = [];
    for (const p of plans) out.push(await this.adminView(p));
    return out;
  }

  /** New provider prices for the intervals whose price changed; the old ids go to the price history. */
  private async newPrices(plan: PlanRow, code: string, name: string, currency: string, changed: { interval: BillingInterval; from: number | null; to: number }[]) {
    const ids = parseIds(plan.providerPlanIds);
    const history = parseHistory(plan.priceHistory);
    const made: PlanEditResult["newPrices"] = [];
    const { make, drop } = this.priceProviders();
    const until = new Date().toISOString();
    for (const c of changed) {
      for (const provider of make) {
        const previous = plan.id ? this.currentPriceId(plan, provider, c.interval) : null;
        const { id } = await this.adapters[provider].createPrice({ planCode: code, planName: name, interval: c.interval, amount: c.to, currency, previousPriceId: provider === "stripe" ? previous : null });
        if (previous && c.from !== null) history.push({ provider, interval: c.interval, priceId: previous, amount: c.from.toFixed(2), currency, until });
        const own = { ...(ids[provider] ?? {}) } as Record<string, unknown>;
        own[c.interval] = id;
        (ids as Record<string, unknown>)[provider] = own;
        made.push({ provider, interval: c.interval, priceId: id, amount: c.to.toFixed(2) });
      }
      for (const provider of drop) {
        const previous = this.currentPriceId(plan, provider, c.interval);
        if (previous && c.from !== null) history.push({ provider, interval: c.interval, priceId: previous, amount: c.from.toFixed(2), currency, until });
        const own = { ...(ids[provider] ?? {}) } as Record<string, unknown>;
        delete own[c.interval];
        (ids as Record<string, unknown>)[provider] = own;
      }
    }
    return { ids: planProviderIdsSchema.parse(ids), history, made };
  }

  /**
   * Super-admin: edit a plan. A new price makes new provider prices (they can't be changed in place) used by new
   * checkouts and plan changes; salons already paying keep their price until they change plan (grandfathered).
   * Limits apply to every salon on the plan at once: one already over a lowered limit keeps everything but can't add
   * more (the same rule as a downgrade). Yearly follows 10 × monthly unless set by hand (yearlyPrice null: back to that).
   */
  async updatePlan(planId: string, raw: AdminPlanUpdateInput, actor: BillingActor): Promise<PlanEditResult> {
    const input = new ZodPipe(adminPlanUpdateSchema).transform(raw);
    const plan = await this.prisma.plan.findUnique({ where: { id: planId } });
    if (!plan) throw notFound("PLAN_NOT_FOUND", "No such plan");
    const oldMonthly = Number(plan.priceMonthly.toString());
    const oldYearly = Number(plan.priceYearly.toString());
    const monthly = input.monthlyPrice ?? oldMonthly;
    const yearlySet = input.yearlyPrice === undefined ? plan.yearlyPriceSet : input.yearlyPrice !== null;
    const yearly = typeof input.yearlyPrice === "number" ? input.yearlyPrice : yearlySet ? oldYearly : yearlyPrice(monthly);
    const name = input.name ?? plan.name;
    const changed: { interval: BillingInterval; from: number | null; to: number }[] = [];
    if (monthly !== oldMonthly) changed.push({ interval: "month", from: oldMonthly, to: monthly });
    if (yearly !== oldYearly) changed.push({ interval: "year", from: oldYearly, to: yearly });
    const prices = changed.length ? await this.newPrices(plan, plan.code, name, plan.currency, changed) : null;
    const limits = input.limits ? planLimitsSchema.parse({ ...parseLimits(plan.limits), ...input.limits }) : parseLimits(plan.limits);
    const pick = (p: PlanRow) => ({ name: p.name, priceMonthly: p.priceMonthly.toString(), priceYearly: p.priceYearly.toString(), yearlyPriceSet: !!p.yearlyPriceSet, limits: parseLimits(p.limits), active: p.isPublic, sort: p.sort, providerPlanIds: parseIds(p.providerPlanIds) });
    const view = await withUser(this.prisma, actor.userId, async (tx) => {
      const n = await tx.plan.updateMany({
        where: { id: planId, updatedAt: plan.updatedAt },
        data: {
          name,
          priceMonthly: monthly.toFixed(2),
          priceYearly: yearly.toFixed(2),
          yearlyPriceSet: yearlySet,
          limits,
          ...(input.active !== undefined ? { isPublic: input.active } : {}),
          ...(input.sort !== undefined ? { sort: input.sort } : {}),
          ...(prices ? { providerPlanIds: prices.ids, priceHistory: prices.history as unknown as object[] } : {}),
        },
      });
      if (n.count !== 1) throw conflict("PLAN_CHANGED", "Someone else changed this plan meanwhile: reload it and try again");
      const after = await tx.plan.findUniqueOrThrow({ where: { id: planId } });
      await this.audit.write(tx, { tenantId: null, userId: actor.userId, action: "admin.plan.updated", entity: "plan", entityId: planId, diff: { plan: plan.code, before: pick(plan), after: pick(after), ...(prices ? { newPrices: prices.made } : {}) }, ip: actor.ip });
      return after;
    });
    return { plan: await this.adminView(view), newPrices: prices?.made ?? [] };
  }

  /** Super-admin: a new plan, with its provider prices made at once (fake mode: stand-in ids). */
  async createPlan(raw: AdminPlanCreateInput, actor: BillingActor): Promise<PlanEditResult> {
    const input = new ZodPipe(adminPlanCreateSchema).transform(raw);
    if (await this.prisma.plan.findUnique({ where: { code: input.code }, select: { id: true } })) throw conflict("PLAN_CODE_TAKEN", "A plan with this code already exists");
    const yearly = input.yearlyPrice ?? yearlyPrice(input.monthlyPrice);
    const blank = { id: "", code: input.code, name: input.name, priceMonthly: 0, priceYearly: 0, currency: input.currency, limits: {}, features: {}, providerPlanIds: {}, isPublic: false, sort: 0, priceHistory: [] } as unknown as PlanRow;
    const prices = await this.newPrices(blank, input.code, input.name, input.currency, [
      { interval: "month", from: null, to: input.monthlyPrice },
      { interval: "year", from: null, to: yearly },
    ]);
    const view = await withUser(this.prisma, actor.userId, async (tx) => {
      const rows = await tx.$queryRaw<{ id: string }[]>`
        INSERT INTO plans (code, name, price_monthly, price_yearly, yearly_price_set, currency, limits, features, provider_plan_ids, is_public, sort, updated_at)
        VALUES (${input.code}, ${input.name}, ${input.monthlyPrice.toFixed(2)}::numeric, ${yearly.toFixed(2)}::numeric, ${input.yearlyPrice !== null}, ${input.currency},
                ${JSON.stringify(input.limits)}::jsonb, ${JSON.stringify(input.features)}::jsonb, ${JSON.stringify(prices.ids)}::jsonb, ${input.active}, ${input.sort}, now())
        ON CONFLICT (code) DO NOTHING RETURNING id`;
      if (!rows[0]) throw conflict("PLAN_CODE_TAKEN", "A plan with this code already exists");
      const after = await tx.plan.findUniqueOrThrow({ where: { id: rows[0].id } });
      await this.audit.write(tx, {
        tenantId: null,
        userId: actor.userId,
        action: "admin.plan.created",
        entity: "plan",
        entityId: after.id,
        diff: { plan: after.code, before: null, after: { name: after.name, currency: after.currency, priceMonthly: after.priceMonthly.toString(), priceYearly: after.priceYearly.toString(), yearlyPriceSet: after.yearlyPriceSet, limits: input.limits, features: input.features, active: after.isPublic, sort: after.sort }, newPrices: prices.made },
        ip: actor.ip,
      });
      return after;
    });
    return { plan: await this.adminView(view), newPrices: prices.made };
  }

  /** What a subscription pays for its plan, per unit: the price it was bought at (kept after a price change), else the plan's. */
  private paidPrice(plan: PlanRow, provider: BillingProviderName, interval: BillingInterval, priceId: string | null): { amount: number; grandfathered: boolean } {
    const old = priceId ? parseHistory(plan.priceHistory).find((h) => h.provider === provider && h.priceId === priceId && h.interval === interval) : undefined;
    if (old && priceId !== this.currentPriceId(plan, provider, interval)) return { amount: Number(old.amount), grandfathered: true };
    return { amount: Number((interval === "year" ? plan.priceYearly : plan.priceMonthly).toString()), grandfathered: false };
  }

  /**
   * A salon's recurring amount per month (Dev B's MRR): the plan at the price it pays (yearly / 12) × its quantity
   * (locations on a per-location plan), plus every add-on item. All add-ons recur with the subscription: extra staff and
   * extra phone numbers are billed per unit each period, and packs are bought as subscription items too (they renew until
   * set back to 0); none is a one-off. Null: no live subscription (trial, read-only after the trial, cancelled).
   */
  async recurringMonthly(tenantId: string): Promise<RecurringAmount | null> {
    return withTenant(this.prisma, tenantId, async (tx) => {
      const sub = await this.liveSub(tx, tenantId);
      if (!sub || !sub.planId) return null;
      const plan = await tx.plan.findUnique({ where: { id: sub.planId } });
      if (!plan) return null;
      const interval = (sub.interval === "year" ? "year" : "month") as BillingInterval;
      const perMonth = (v: number) => (interval === "year" ? v / 12 : v);
      const paid = this.paidPrice(plan, sub.provider as BillingProviderName, interval, sub.providerPriceId);
      const base = perMonth(paid.amount) * sub.quantity;
      const f = parseFeatures(plan.features);
      const limits = parseLimits(plan.limits);
      const usage = await planUsage(tx, tenantId);
      const used = (m: string) => usage.find((u) => u.metric === m)?.used ?? 0;
      const branches = Math.max(1, used("branches"));
      const extras: RecurringAmount["extras"] = [];
      const add = (metric: string, quantity: number, unitPrice: number) => {
        if (quantity > 0) extras.push({ metric, quantity, unitPrice: unitPrice.toFixed(2), monthly: (quantity * unitPrice).toFixed(2), recurring: true });
      };
      // Extras' prices are monthly (plans.features.extra); a yearly subscription's extra items are counted at the same
      // monthly price (what the provider's yearly add-on price is set to is the platform owner's: to be confirmed).
      if (f.extra.staff && limits.staff != null) add("staff", Math.max(0, used("staff") - limits.staff), f.extra.staff.price);
      if (f.extra.phoneNumbers && limits.phoneNumbers != null) add("phoneNumbers", Math.max(0, used("phoneNumbers") - limits.phoneNumbers * (f.perLocation ? branches : 1)), f.extra.phoneNumbers.price);
      for (const a of await tx.billingAddon.findMany({ where: { tenantId, packs: { gt: 0 } }, orderBy: { metric: "asc" } })) {
        const pack = f.packs[a.metric as PackMetric];
        if (pack?.price != null) add(a.metric, a.packs, pack.price);
      }
      const total = base + extras.reduce((t, e) => t + Number(e.monthly), 0);
      return { currency: plan.currency, interval, plan: { code: plan.code, amount: base.toFixed(2), grandfathered: paid.grandfathered }, extras, total: total.toFixed(2) };
    });
  }

  /* ------------------------------------------------------------ invoices */

  /** GET /billing/invoices */
  async invoices(a: TenantAuth) {
    const rows = await withTenant(this.prisma, a.tenantId, (tx) => tx.platformInvoice.findMany({ where: { tenantId: a.tenantId }, orderBy: [{ issuedAt: "desc" }, { createdAt: "desc" }], take: 200 }), { userId: a.userId });
    return {
      data: rows.map((r) => ({
        id: r.id,
        number: r.number,
        status: r.status,
        currency: r.currency,
        subtotal: r.subtotal.toFixed(2),
        tax: r.tax.toFixed(2),
        amount: r.amount.toFixed(2),
        issuedAt: r.issuedAt.toISOString(),
        paidAt: iso(r.paidAt),
        periodStart: iso(r.periodStart),
        periodEnd: iso(r.periodEnd),
        hostedUrl: r.hostedUrl,
      })),
    };
  }

  /** GET /billing/invoices/:id/pdf: the receipts' 80 mm PDF (Phase 8), issued by the platform to the salon. */
  async invoicePdf(a: TenantAuth, id: string): Promise<{ name: string; pdf: Buffer }> {
    const r = await withTenant(
      this.prisma,
      a.tenantId,
      async (tx) => {
        const inv = await tx.platformInvoice.findFirst({ where: { tenantId: a.tenantId, id } });
        if (!inv) return null;
        const t = await tx.tenant.findUniqueOrThrow({ where: { id: a.tenantId }, select: { name: true, locale: true, country: true } });
        return { inv, t };
      },
      { userId: a.userId },
    );
    if (!r) throw notFound("NOT_FOUND", "No such invoice");
    return { name: `${r.inv.number}.pdf`.replace(/[^A-Za-z0-9._-]/g, ""), pdf: await this.pdf.render(invoiceDoc(this.env.APP_NAME, r.t, r.inv)) };
  }

  /* ------------------------------------------------------------ webhooks */

  /** POST /webhooks/stripe, /webhooks/razorpay: the platform's own billing events, signed with the platform's secret. */
  async webhook(provider: string, raw: Buffer | undefined, headers: Record<string, string | string[] | undefined>) {
    if (!(BILLING_PROVIDERS as readonly string[]).includes(provider)) throw notFound("NOT_FOUND", "Unknown webhook");
    if (!raw?.length) throw badSignature();
    const e = this.adapters[provider as BillingProviderName].parseWebhook(raw, headers);
    if (e.kind === "ignored") {
      if (e.note) this.log.warn(`billing ${e.provider} event ${e.id} (${e.type}): ${e.note}`);
      return { received: true, handled: false };
    }
    // The salon is the one whose customer (or subscription) this is: the ids we stored, never the metadata alone.
    const tenantId = await tenantByBillingRef(this.prisma, e.provider, e.customerId, e.subscriptionId);
    if (!tenantId) {
      this.log.warn(`billing ${e.provider} event ${e.id} (${e.type}) is for no salon we know`);
      return { received: true, handled: false };
    }
    // Review item 19: a salon in the metadata that isn't the customer's: logged and acknowledged (200), never applied, so
    // the provider doesn't retry it for days.
    if (e.tenantId && e.tenantId !== tenantId) {
      this.log.error(`billing ${e.provider} event ${e.id} (${e.type}) names salon ${e.tenantId} but its customer is salon ${tenantId}: not applied (TENANT_MISMATCH)`);
      return { received: true, handled: false, reason: "TENANT_MISMATCH" };
    }
    const ctx: ApplyContext = { sync: false, cancel: [] };
    const r = await withTenant(this.prisma, tenantId, async (tx) => {
      // Review items 1, 2: one event (or dunning step, or admin change) per salon at a time, before anything is read.
      await this.lock(tx, tenantId);
      const seen = await tx.$queryRaw<{ id: string }[]>`
        INSERT INTO billing_events (tenant_id, provider, event_id, body_key, type, event_created, outcome)
        VALUES (${tenantId}::uuid, ${e.provider}, ${e.id}, ${e.bodyKey}, ${e.type}, ${e.created}, 'applied')
        ON CONFLICT DO NOTHING RETURNING id`;
      if (!seen.length) return { duplicate: true as const };
      const outcome = (await this.tooOld(tx, tenantId, e)) ? "stale" : await this.apply(tx, tenantId, e, ctx);
      if (outcome !== "applied") await tx.billingEvent.update({ where: { id: seen[0]!.id }, data: { outcome } });
      if (outcome === "applied")
        await this.audit.write(tx, { tenantId, userId: null, action: `billing.${e.kind}`, entity: "tenant", entityId: tenantId, diff: { provider: e.provider, event: e.type, eventId: e.id }, impersonatorId: null });
      return { outcome };
    });
    // A second paid subscription is ended at the provider at once (its refund is made by hand; review item 10).
    for (const c of ctx.cancel) {
      try {
        await this.adapters[c.provider].cancelNow(c.subscriptionId);
      } catch (err) {
        this.log.error(`billing: the second ${c.provider} subscription ${c.subscriptionId} of salon ${tenantId} wasn't cancelled: cancel it in the provider's dashboard (${String(err)})`);
      }
    }
    if ("duplicate" in r) return { received: true, handled: false, duplicate: true };
    if (r.outcome === "applied") {
      // Review item 8: the extras are pushed when the checkout completes and when the subscription first becomes live.
      if (e.kind === "checkout_completed" || ctx.sync) this.syncItemsLater(tenantId);
      await this.changed(tenantId);
    }
    return { received: true, handled: r.outcome === "applied", outcome: r.outcome };
  }

  /**
   * Review item 7: a Razorpay event made more than a day before the newest one applied for the salon is a replay (its
   * signature never expires): stale. Stripe's signatures carry a 5-minute timestamp, so this is Razorpay's only.
   */
  private async tooOld(tx: Tx, tenantId: string, e: BillingEvent): Promise<boolean> {
    if (e.provider !== "razorpay") return false;
    const last = await tx.billingEvent.aggregate({ where: { tenantId, provider: "razorpay", outcome: "applied" }, _max: { eventCreated: true } });
    const newest = last._max.eventCreated;
    return !!newest && e.created.getTime() < newest.getTime() - DAY;
  }

  private async apply(tx: Tx, tenantId: string, e: BillingEvent, ctx: ApplyContext): Promise<"applied" | "stale" | "ignored"> {
    switch (e.kind) {
      case "checkout_completed": {
        if (!e.subscriptionId) return "ignored";
        const row = await tx.subscription.findUnique({ where: { providerSubscriptionId: e.subscriptionId } });
        if (row) return row.tenantId === tenantId && !row.duplicateAt ? "applied" : "ignored";
        if (await this.liveSub(tx, tenantId)) return this.second(tx, tenantId, e, e.subscriptionId, e.customerId, ctx);
        return (await this.rowFor(tx, tenantId, e.provider, e.subscriptionId, e.customerId)) ? "applied" : "ignored";
      }
      case "subscription":
      case "subscription_deleted":
        return this.applySubscription(tx, tenantId, e, ctx);
      case "invoice_paid":
      case "invoice_failed": {
        // Razorpay's charged / pending events carry the subscription too: a stale or ignored one ends it there.
        if (e.subscription) {
          const s = await this.applySubscription(tx, tenantId, { ...e, kind: "subscription" }, ctx);
          if (s !== "applied") return s;
        }
        return this.applyInvoice(tx, tenantId, e, ctx);
      }
      default:
        return "ignored";
    }
  }

  /**
   * The salon's row for a provider subscription. Nothing when the id is already another salon's (RLS hides that row; the
   * unique index still holds): such an event is ignored rather than failing (and being retried) for ever.
   */
  private async newSub(tx: Tx, tenantId: string, provider: string, subscriptionId: string, customerId: string | null) {
    const r = await tx.$queryRaw<{ id: string }[]>`
      INSERT INTO subscriptions (tenant_id, provider, provider_subscription_id, provider_customer_id, status)
      VALUES (${tenantId}::uuid, ${provider}, ${subscriptionId}, ${customerId}, 'incomplete')
      ON CONFLICT DO NOTHING RETURNING id`;
    return r[0] ? tx.subscription.findUniqueOrThrow({ where: { id: r[0].id } }) : null;
  }

  /** Review item A: made, or already there (another delivery made it): the event is applied to it, never dropped. */
  private async rowFor(tx: Tx, tenantId: string, provider: string, subscriptionId: string, customerId: string | null) {
    const made = await this.newSub(tx, tenantId, provider, subscriptionId, customerId);
    if (made) return made;
    const row = await tx.subscription.findUnique({ where: { providerSubscriptionId: subscriptionId } });
    return row && row.tenantId === tenantId ? row : null;
  }

  /**
   * A second paid subscription while one is live (two checkouts both paid; review item 10): kept as a record, ended at
   * the provider at once (after the commit), audited for the platform to refund by hand. Never refunded automatically.
   */
  private async second(tx: Tx, tenantId: string, e: BillingEvent, subscriptionId: string, customerId: string | null, ctx: ApplyContext): Promise<"ignored"> {
    const r = await tx.$queryRaw<{ id: string }[]>`
      INSERT INTO subscriptions (tenant_id, provider, provider_subscription_id, provider_customer_id, status, duplicate_at, cancelled_at)
      VALUES (${tenantId}::uuid, ${e.provider}, ${subscriptionId}, ${customerId}, 'cancelled', now(), now())
      ON CONFLICT DO NOTHING RETURNING id`;
    if (!r[0]) return "ignored";
    this.log.error(`billing: salon ${tenantId} paid a second ${e.provider} subscription ${subscriptionId}: not applied, cancelled at the provider; refund it in the provider's dashboard`);
    await this.audit.write(tx, {
      tenantId,
      userId: null,
      action: "billing.duplicate_subscription",
      entity: "tenant",
      entityId: tenantId,
      diff: { provider: e.provider, subscriptionId, event: e.type, eventId: e.id, refund: "by hand" },
      impersonatorId: null,
    });
    ctx.cancel.push({ provider: e.provider, subscriptionId });
    return "ignored";
  }

  private async applySubscription(tx: Tx, tenantId: string, e: BillingEvent, ctx: ApplyContext): Promise<"applied" | "stale" | "ignored"> {
    const s = e.subscription;
    if (!s?.id) return "ignored";
    let row = await tx.subscription.findUnique({ where: { providerSubscriptionId: s.id } });
    if (row && row.tenantId !== tenantId) return "ignored";
    // A second subscription's own events (its cancellation, its invoices) never touch the salon.
    if (row?.duplicateAt) return "ignored";
    const deleted = e.kind === "subscription_deleted" || s.status === "cancelled";
    // Review item 1: cancelled is final: only another deletion is looked at after it.
    if (row?.status === "cancelled" && !deleted) return "stale";
    // Out of order: an event older than the newest one applied changes nothing. At the same time, a deletion wins: it
    // applies after an update, and an update after it is refused above.
    if (row?.lastEventAt && e.created < row.lastEventAt) return "stale";
    const isNew = !row;
    if (!row) {
      if (await this.liveSub(tx, tenantId)) return this.second(tx, tenantId, e, s.id, s.customerId, ctx);
      row = await this.rowFor(tx, tenantId, e.provider, s.id, s.customerId);
      if (!row) return "ignored";
    }
    const wasCancelled = row.status === "cancelled";
    const plan = await this.planForPrice(tx, e.provider, s.priceId, s.planCode);
    // A downgrade waits for the next period: the old plan's limits stay until the provider starts it.
    const rolled = !!(row.currentPeriodStart && s.periodStart && s.periodStart.getTime() > row.currentPeriodStart.getTime());
    let planId = row.planId;
    let pendingPlanId = row.pendingPlanId;
    let pendingInterval = row.pendingInterval;
    let pendingFromPriceId = row.pendingFromPriceId;
    let interval = s.interval ?? row.interval;
    if (!row.pendingPlanId) planId = plan?.id ?? planId;
    else if (rolled) {
      planId = row.pendingPlanId;
      interval = row.pendingInterval ?? interval;
      pendingPlanId = null;
      pendingInterval = null;
      pendingFromPriceId = null;
    } else interval = row.interval;
    const quantity = Math.max(1, s.quantity);
    // Review item 1: written only if nobody changed the row since it was read (the lock makes that the rule anyway).
    const n = await tx.subscription.updateMany({
      where: { id: row.id, status: row.status, lastEventAt: row.lastEventAt },
      data: {
        status: deleted ? "cancelled" : s.status,
        interval,
        quantity,
        // Review item 9: the most locations paid for this period (a new period starts from what it bills).
        periodQuantity: rolled || isNew ? quantity : Math.max(row.periodQuantity, quantity),
        currentPeriodStart: s.periodStart ?? row.currentPeriodStart,
        currentPeriodEnd: s.periodEnd ?? row.currentPeriodEnd,
        cancelAtPeriodEnd: deleted ? false : s.cancelAtPeriodEnd,
        providerCustomerId: s.customerId ?? row.providerCustomerId,
        providerPriceId: s.priceId ?? row.providerPriceId,
        lastEventAt: e.created,
        planId,
        pendingPlanId: deleted ? null : pendingPlanId,
        pendingInterval: deleted ? null : pendingInterval,
        pendingFromPriceId: deleted ? null : pendingFromPriceId,
        cancelledAt: deleted ? row.cancelledAt ?? s.cancelledAt ?? e.created : null,
      },
    });
    if (n.count !== 1) return "stale";
    // A new period: packs bought for it are what it allows (a decrease made last period now counts).
    if (rolled) await tx.$executeRaw`UPDATE billing_addons SET period_packs = packs, updated_at = now() WHERE tenant_id = ${tenantId}::uuid AND period_packs <> packs`;
    if (deleted) {
      if (!wasCancelled) await this.ended(tx, tenantId, e.created);
    } else if (s.status === "active" || s.status === "trialing") {
      if (isNew || row.status === "incomplete") ctx.sync = true;
      await this.restore(tx, tenantId, planId);
    } else if (s.status === "past_due") await this.pastDue(tx, tenantId, e.created);
    return "applied";
  }

  private async applyInvoice(tx: Tx, tenantId: string, e: BillingEvent, ctx: ApplyContext): Promise<"applied" | "stale" | "ignored"> {
    const i = e.invoice;
    if (!i?.id) return "ignored";
    const paid = e.kind === "invoice_paid";
    // Review item 10: only the salon's live subscription's invoices count. One whose subscription we haven't seen yet
    // (the invoice came first: review item A) makes its row, unless another subscription is live (a second one).
    let sub = e.subscriptionId ? await tx.subscription.findUnique({ where: { providerSubscriptionId: e.subscriptionId } }) : await this.liveSub(tx, tenantId);
    if (e.subscriptionId && !sub) {
      if (await this.liveSub(tx, tenantId)) return this.second(tx, tenantId, e, e.subscriptionId, e.customerId, ctx);
      sub = await this.rowFor(tx, tenantId, e.provider, e.subscriptionId, e.customerId);
    }
    if (!sub || sub.tenantId !== tenantId || sub.duplicateAt || sub.status === "cancelled") return "ignored";
    const live = await this.liveSub(tx, tenantId);
    if (live && live.id !== sub.id) return "ignored";
    const existing = await tx.platformInvoice.findFirst({ where: { tenantId, provider: e.provider, providerInvoiceId: i.id } });
    const data = {
      amount: major(i.total),
      tax: major(i.tax),
      subtotal: major(i.subtotal),
      currency: i.currency,
      periodStart: i.periodStart,
      periodEnd: i.periodEnd,
      lines: i.lines.map((l) => ({ description: l.description, quantity: l.quantity, amount: major(l.amount) })),
      hostedUrl: i.hostedUrl,
    };
    if (!paid) {
      if (existing?.status === "paid") return "stale"; // a failure reported after the payment
      // Review item C: a failure older than a payment already taken changes nothing and makes no "unpaid" row.
      const later = await tx.platformInvoice.count({ where: { tenantId, status: "paid", paidAt: { gt: e.created } } });
      if (later) return "stale";
      if (!existing) await tx.platformInvoice.create({ data: { tenantId, provider: e.provider, providerInvoiceId: i.id, status: "open", issuedAt: e.created, paidAt: null, ...data } });
      else await tx.platformInvoice.update({ where: { id: existing.id }, data });
      if (sub.status === "active" || sub.status === "trialing") await tx.subscription.update({ where: { id: sub.id }, data: { status: "past_due" } });
      await this.pastDue(tx, tenantId, e.created);
      return "applied";
    }
    if (!existing) await tx.platformInvoice.create({ data: { tenantId, provider: e.provider, providerInvoiceId: i.id, status: "paid", issuedAt: e.created, paidAt: e.created, ...data } });
    else await tx.platformInvoice.update({ where: { id: existing.id }, data: { ...data, status: "paid", paidAt: existing.paidAt ?? e.created } });
    // Review item 4: a payment lifts past due only when it is the subscription's own (first or renewal) charge, or when
    // no open invoice is left; a small one-off (a proration) while the renewal is unpaid changes nothing.
    const renewal = i.billingReason === "subscription_cycle" || i.billingReason === "subscription_create";
    const open = await tx.platformInvoice.count({ where: { tenantId, status: "open" } });
    if (!renewal && open > 0) return "applied";
    // Review item A: a subscription row still incomplete whose invoice is paid is live.
    if (sub.status === "incomplete" || sub.status === "past_due") {
      await tx.subscription.update({ where: { id: sub.id }, data: { status: "active" } });
      if (sub.status === "incomplete") ctx.sync = true;
    }
    await this.restore(tx, tenantId, sub.planId);
    return "applied";
  }

  /** Paid: back to active (from trial, past due, or billing's read-only / suspension). Never lifts an admin suspension. */
  private async restore(tx: Tx, tenantId: string, planId: string | null) {
    const t = await tx.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { status: true } });
    const tb = await tx.tenantBilling.findUnique({ where: { tenantId } });
    const wasRestricted = t.status === "past_due" || t.status === "read_only" || t.status === "suspended";
    await tx.tenantBilling.upsert({
      where: { tenantId },
      create: { tenantId },
      update: { pastDueSince: null, restrictedSince: null, restrictedReason: null, suspendedSince: null, ...(wasRestricted && !tb?.adminSuspendedAt ? { restoredAt: new Date() } : {}) },
    });
    const status = tb?.adminSuspendedAt || t.status === "cancelled" ? t.status : "active";
    await tx.tenant.update({ where: { id: tenantId }, data: { status, ...(planId ? { planId } : {}) } });
  }

  /** A renewal failed: past due with full access for the grace period (the worker takes it from there). */
  private async pastDue(tx: Tx, tenantId: string, at: Date) {
    const t = await tx.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { status: true } });
    const tb = await tx.tenantBilling.findUnique({ where: { tenantId } });
    await tx.tenantBilling.upsert({ where: { tenantId }, create: { tenantId, pastDueSince: at }, update: tb?.pastDueSince ? {} : { pastDueSince: at } });
    if (t.status === "active" || t.status === "trial") await tx.tenant.update({ where: { id: tenantId }, data: { status: "past_due" } });
  }

  /** The subscription ended (cancelled at the period's end, or by the provider): read-only. */
  private async ended(tx: Tx, tenantId: string, at: Date) {
    const t = await tx.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { status: true } });
    if (t.status === "suspended" || t.status === "cancelled") return;
    await tx.tenantBilling.upsert({
      where: { tenantId },
      create: { tenantId, restrictedSince: at, restrictedReason: "cancelled" },
      update: { restrictedSince: at, restrictedReason: "cancelled", pastDueSince: null },
    });
    await tx.tenant.update({ where: { id: tenantId }, data: { status: "read_only" } });
  }

  /** Everyone signed in sees the change at once: the membership cache is dropped and the dashboards told. */
  private async changed(tenantId: string) {
    await this.memberships.invalidate(tenantId);
    this.realtime.toTenant(tenantId, "tenant.updated", { area: "billing" });
  }
}

/* ------------------------------------------------------------ the invoice PDF */

const INVOICE_STAMP: Record<string, string | null> = { paid: null, open: "UNPAID", draft: "DRAFT", void: "VOID", uncollectible: "UNPAID" };

/**
 * A platform invoice laid out by the receipts' renderer (receipt-pdf.worker.mjs, 80 mm): the platform is the issuer, the
 * salon is billed. English labels (the platform bills in English; translations to be confirmed).
 */
export function invoiceDoc(
  issuer: string,
  t: { name: string; locale: string; country: string },
  inv: { number: string; status: string; currency: string; subtotal: { toString(): string }; tax: { toString(): string }; amount: { toString(): string }; issuedAt: Date; paidAt: Date | null; periodStart: Date | null; periodEnd: Date | null; lines: unknown; provider: string | null },
): ReceiptDoc {
  const fmt = new Intl.NumberFormat(`en-${t.country}`, { style: "currency", currency: inv.currency });
  const printable = (s: string) => s.replace(/\u202f/g, "\u00a0");
  const money = (v: { toString(): string } | number) => printable(fmt.format(Number(v.toString())));
  const day = (d: Date) => printable(new Intl.DateTimeFormat(`en-${t.country}`, { dateStyle: "medium", timeZone: "UTC" }).format(d));
  const header = [`Billed to: ${t.name}`];
  const meta: ReceiptRow[] = [
    { label: "Invoice no.", value: inv.number },
    { label: "Date", value: day(inv.issuedAt) },
  ];
  if (inv.periodStart && inv.periodEnd) meta.push({ label: "Period", value: `${day(inv.periodStart)} – ${day(inv.periodEnd)}` });
  const raw = Array.isArray(inv.lines) ? (inv.lines as { description?: unknown; quantity?: unknown; amount?: unknown }[]) : [];
  const lines: ReceiptLine[] = raw.map((l) => ({
    name: typeof l.description === "string" && l.description ? l.description : "Subscription",
    amount: money(Number(l.amount ?? 0)),
    details: Number(l.quantity ?? 1) !== 1 ? [`× ${Number(l.quantity)}`] : [],
  }));
  const totals: ReceiptRow[] = [{ label: "Subtotal", value: money(inv.subtotal) }];
  // Review item 16: a coupon or discount: the subtotal less the total before tax.
  const discount = Math.round((Number(inv.subtotal.toString()) - (Number(inv.amount.toString()) - Number(inv.tax.toString()))) * 100) / 100;
  if (discount > 0) totals.push({ label: "Discount", value: `-${money(discount)}` });
  if (Number(inv.tax.toString()) > 0) totals.push({ label: "Tax", value: money(inv.tax) });
  totals.push({ label: "Total", value: money(inv.amount), bold: true });
  const payments: ReceiptRow[] = inv.paidAt ? [{ label: `Paid ${day(inv.paidAt)}`, value: money(inv.amount) }] : [{ label: "Balance due", value: money(inv.amount), bold: true }];
  const footer = [`${issuer} subscription`];
  const stamp = INVOICE_STAMP[inv.status] ?? null;
  // The receipts' own sizing (receipt.ts buildReceipt): about 34 characters a line, 12.5 points a line.
  const rows = (s: string) => Math.max(1, Math.ceil(s.length / 34));
  const count =
    rows(issuer) * 1.4 +
    header.reduce((a, s) => a + rows(s), 0) +
    2 +
    (stamp ? 2 : 0) +
    meta.length +
    lines.reduce((a, l) => a + rows(l.name) + l.details.length, 0) +
    totals.length +
    1 +
    payments.length +
    footer.reduce((a, s) => a + rows(s), 0);
  return { title: "Invoice", stamp, salon: issuer, date: meta[1]!.value, header, meta, lines, totals, payments, footer, height: Math.ceil(80 + count * 12.5) };
}
