import { BadRequestException, Inject, Injectable, NotFoundException } from "@nestjs/common";
import { Prisma, type PrismaClient, type Tx, withTenant } from "@salon/db";
import { provinceOf, type TaxComponent } from "@salon/domain";
import type { BookingSettingsInput, BranchCreate, ReceiptSettingsInput, BranchUpdate, ClosureCreate, ClosureUpdate, TaxPresetInput, TaxRateCreate, TaxRateUpdate } from "@salon/shared";
import { CLOSURE_MAX_DAYS } from "@salon/shared";
import { AuditService } from "../../common/audit.service";
import type { TenantAuth } from "../../common/auth-context";
import { RealtimeService } from "../../common/realtime.service";
import { BillingService } from "../billing/billing.service";
import { assertPlanRoom } from "../billing/limits";
import { PRISMA } from "../../infra/infra.module";

const notFound = (what: string) => new NotFoundException({ code: "NOT_FOUND", message: `${what} not found` });
const invalid = (code: string, message: string, field?: string) =>
  new BadRequestException({ code, message, ...(field ? { fields: { [field]: [message] } } : {}) });

/** Dates are stored as Postgres `date`; the API speaks "YYYY-MM-DD". */
const toDate = (v: string) => new Date(`${v}T00:00:00Z`);
const fromDate = (d: Date) => d.toISOString().slice(0, 10);

type BranchRow = Prisma.BranchGetPayload<object>;
const branchOut = (b: BranchRow) => ({
  id: b.id,
  name: b.name,
  address: b.address,
  city: b.city,
  phone: b.phone,
  timezone: b.timezone,
  region: b.region,
  lat: b.lat,
  lng: b.lng,
  isDefault: b.isDefault,
  isActive: b.isActive,
});
const closureOut = (c: Prisma.ClosureGetPayload<object>) => ({ id: c.id, branchId: c.branchId, startsOn: fromDate(c.startsOn), endsOn: fromDate(c.endsOn), reason: c.reason });
type TaxRow = Prisma.TaxRateGetPayload<object>;
/** The parts of a rate; a rate saved without parts is one part named after it. */
export const partsOf = (t: Pick<TaxRow, "name" | "rate" | "components">): TaxComponent[] => {
  const parts = (t.components ?? []) as unknown as TaxComponent[];
  return parts.length ? parts : [{ code: "TAX", name: t.name, rate: t.rate.toString() }];
};
const pct = (d: Prisma.Decimal) => d.toFixed(4).replace(/\.?0+$/, "");
const taxOut = (t: TaxRow) => ({
  id: t.id,
  name: t.name,
  rate: pct(t.rate),
  components: partsOf(t).map((c) => ({ ...c, rate: String(c.rate) })),
  isInclusive: t.isInclusive,
  isDefault: t.isDefault,
  isProductDefault: t.isProductDefault,
});
const hoursOut = (rows: Prisma.BusinessHourGetPayload<object>[]) =>
  Array.from({ length: 7 }, (_, weekday) => {
    const h = rows.find((x) => x.weekday === weekday);
    return { weekday, isClosed: h?.isClosed ?? true, openTime: h?.openTime ?? null, closeTime: h?.closeTime ?? null, breakStart: h?.breakStart ?? null, breakEnd: h?.breakEnd ?? null };
  });

/** Defaults the table itself would give a new row (a salon made before booking_settings existed has none yet). */
const BOOKING_DEFAULTS = {
  slotIntervalMin: 15,
  minNoticeMin: 60,
  maxAdvanceDays: 60,
  allowAnyStaff: true,
  autoConfirm: true,
  cancelWindowH: 4,
  rescheduleWindowH: 4,
  depositMode: "none" as const,
  depositValue: "0.00",
  requireOtp: false,
  waitlistEnabled: true,
  termsText: null as string | null,
  googleReviewUrl: null as string | null,
  reviewRequests: true,
  reviewRequestDelayH: 2,
};

/**
 * Branches, opening hours, closures, booking policy and tax rates (PLAN.md §6). Everyone in the salon can read them (the
 * calendar and the till need them); changing them needs `settings.manage`. Every change is audited and announced to the
 * salon's open pages.
 */
@Injectable()
export class SetupService {
  constructor(
    @Inject(PRISMA) private readonly prisma: PrismaClient,
    private readonly audit: AuditService,
    private readonly realtime: RealtimeService,
    private readonly billing: BillingService,
  ) {}

  private tx<T>(a: TenantAuth, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return withTenant(this.prisma, a.tenantId, fn, { userId: a.userId });
  }

  /** Run a change, audit it and tell the salon's pages which settings area moved. */
  private async change<T>(a: TenantAuth, area: string, action: string, fn: (tx: Tx) => Promise<{ out: T; entityId?: string; diff?: Prisma.InputJsonValue }>): Promise<T> {
    const out = await this.tx(a, async (tx) => {
      const r = await fn(tx);
      await this.audit.write(tx, { tenantId: a.tenantId, userId: a.userId, action, entity: area, entityId: r.entityId, diff: r.diff, ip: a.ip });
      return r.out;
    });
    this.realtime.toTenant(a.tenantId, "settings.changed", { area });
    return out;
  }

  /**
   * "Exactly one main branch / default tax rate" changes clear the old flag and set the new one. Two of them at once would
   * collide (or, for tax rates, leave two defaults), so they queue on a per-salon lock held until the transaction ends.
   */
  private lockDefaults(tx: Tx, tenantId: string, what: "branch" | "tax") {
    return tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`${tenantId}:default-${what}`}, 0))`;
  }

  /* ---------------- branches ---------------- */

  /** A Canadian salon's branch is in one of the 13 provinces and territories; elsewhere any 2-letter code is taken. */
  private async region(tx: Tx, tenantId: string, region: string | null | undefined): Promise<string | null> {
    if (!region) return null;
    const t = await tx.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { country: true } });
    if (t.country === "CA" && !provinceOf(region)) throw invalid("VALIDATION_ERROR", "Pick a province or territory", "region");
    return region;
  }

  private async branch(tx: Tx, tenantId: string, id: string) {
    const b = await tx.branch.findFirst({ where: { tenantId, id, deletedAt: null } });
    if (!b) throw notFound("Branch");
    return b;
  }

  listBranches(a: TenantAuth) {
    return this.tx(a, async (tx) => ({
      data: (await tx.branch.findMany({ where: { tenantId: a.tenantId, deletedAt: null }, orderBy: [{ isDefault: "desc" }, { createdAt: "asc" }] })).map(branchOut),
    }));
  }

  getBranch(a: TenantAuth, id: string) {
    return this.tx(a, async (tx) => {
      const b = await this.branch(tx, a.tenantId, id);
      const hours = await tx.businessHour.findMany({ where: { branchId: b.id } });
      return { ...branchOut(b), hours: hoursOut(hours) };
    });
  }

  async createBranch(a: TenantAuth, d: BranchCreate) {
    const out = await this.change(a, "branches", "branch.create", async (tx) => {
      if (d.isDefault && d.isActive === false) throw invalid("VALIDATION_ERROR", "The main branch must be open", "isActive");
      // Phase 16: the plan's branch limit (open branches; a per-location plan bills each one instead).
      if (d.isActive ?? true) await assertPlanRoom(tx, a.tenantId, "branches");
      if (d.isDefault) {
        await this.lockDefaults(tx, a.tenantId, "branch");
        await tx.branch.updateMany({ where: { tenantId: a.tenantId, isDefault: true }, data: { isDefault: false } });
      }
      const b = await tx.branch.create({
        data: {
          tenantId: a.tenantId,
          name: d.name,
          address: d.address ?? null,
          city: d.city ?? null,
          phone: d.phone ?? null,
          timezone: d.timezone,
          region: await this.region(tx, a.tenantId, d.region),
          lat: d.lat ?? null,
          lng: d.lng ?? null,
          isActive: d.isActive ?? true,
          isDefault: d.isDefault ?? false,
        },
      });
      // A new branch starts with the main branch's opening hours; change them after.
      const main = await tx.branch.findFirst({ where: { tenantId: a.tenantId, isDefault: true, deletedAt: null, id: { not: b.id } } });
      const source = main ? await tx.businessHour.findMany({ where: { branchId: main.id } }) : [];
      if (source.length) {
        await tx.businessHour.createMany({
          data: source.map((h) => ({ tenantId: a.tenantId, branchId: b.id, weekday: h.weekday, isClosed: h.isClosed, openTime: h.openTime, closeTime: h.closeTime, breakStart: h.breakStart, breakEnd: h.breakEnd })),
        });
      }
      const hours = await tx.businessHour.findMany({ where: { branchId: b.id } });
      return { out: { ...branchOut(b), hours: hoursOut(hours) }, entityId: b.id };
    });
    this.billing.syncItemsLater(a.tenantId);
    return out;
  }

  async updateBranch(a: TenantAuth, id: string, d: BranchUpdate) {
    const out = await this.change(a, "branches", "branch.update", async (tx) => {
      // Lock before reading, so the "is it the main branch" checks see the result of any change just ahead of us.
      if (d.isDefault !== undefined || d.isActive !== undefined) await this.lockDefaults(tx, a.tenantId, "branch");
      const b = await this.branch(tx, a.tenantId, id);
      if (d.isActive === true && !b.isActive) await assertPlanRoom(tx, a.tenantId, "branches");
      const willBeDefault = d.isDefault ?? b.isDefault;
      const willBeActive = d.isActive ?? b.isActive;
      if (b.isDefault && d.isDefault === false) throw invalid("DEFAULT_BRANCH_REQUIRED", "Make another branch the main one instead", "isDefault");
      if (willBeDefault && !willBeActive) throw invalid("VALIDATION_ERROR", "The main branch must be open", "isActive");
      if (d.isDefault && !b.isDefault) await tx.branch.updateMany({ where: { tenantId: a.tenantId, isDefault: true }, data: { isDefault: false } });
      const next = await tx.branch.update({
        where: { id: b.id },
        data: {
          ...(d.name !== undefined ? { name: d.name } : {}),
          ...(d.address !== undefined ? { address: d.address } : {}),
          ...(d.city !== undefined ? { city: d.city } : {}),
          ...(d.phone !== undefined ? { phone: d.phone } : {}),
          ...(d.timezone !== undefined ? { timezone: d.timezone } : {}),
          ...(d.region !== undefined ? { region: await this.region(tx, a.tenantId, d.region) } : {}),
          ...(d.lat !== undefined ? { lat: d.lat } : {}),
          ...(d.lng !== undefined ? { lng: d.lng } : {}),
          ...(d.isActive !== undefined ? { isActive: d.isActive } : {}),
          ...(d.isDefault !== undefined ? { isDefault: d.isDefault } : {}),
        },
      });
      return { out: branchOut(next), entityId: b.id, diff: d as Prisma.InputJsonValue };
    });
    if (d.isActive !== undefined) this.billing.syncItemsLater(a.tenantId);
    return out;
  }

  removeBranch(a: TenantAuth, id: string) {
    return this.change(a, "branches", "branch.delete", async (tx) => {
      await this.lockDefaults(tx, a.tenantId, "branch");
      const b = await this.branch(tx, a.tenantId, id);
      if (b.isDefault) throw invalid("DEFAULT_BRANCH_REQUIRED", "The main branch can't be removed. Make another branch the main one first.");
      const now = new Date();
      await tx.branch.update({ where: { id: b.id }, data: { deletedAt: now, isActive: false } });
      await tx.closure.updateMany({ where: { tenantId: a.tenantId, branchId: b.id, deletedAt: null }, data: { deletedAt: now } });
      return { out: undefined, entityId: b.id };
    });
  }

  setHours(a: TenantAuth, id: string, days: { weekday: number; isClosed: boolean; openTime?: string | null; closeTime?: string | null; breakStart?: string | null; breakEnd?: string | null }[]) {
    return this.change(a, "hours", "branch.hours", async (tx) => {
      const b = await this.branch(tx, a.tenantId, id);
      for (const d of days) {
        const row = d.isClosed
          ? { isClosed: true, openTime: null, closeTime: null, breakStart: null, breakEnd: null }
          : { isClosed: false, openTime: d.openTime ?? null, closeTime: d.closeTime ?? null, breakStart: d.breakStart ?? null, breakEnd: d.breakEnd ?? null };
        await tx.businessHour.upsert({
          where: { branchId_weekday: { branchId: b.id, weekday: d.weekday } },
          create: { tenantId: a.tenantId, branchId: b.id, weekday: d.weekday, ...row },
          update: row,
        });
      }
      return { out: { hours: hoursOut(await tx.businessHour.findMany({ where: { branchId: b.id } })) }, entityId: b.id };
    });
  }

  /* ---------------- closures ---------------- */

  listClosures(a: TenantAuth, q: { branchId?: string; from?: string }) {
    return this.tx(a, async (tx) => ({
      data: (
        await tx.closure.findMany({
          where: {
            tenantId: a.tenantId,
            deletedAt: null,
            // A branch's closures include the salon-wide ones.
            ...(q.branchId ? { OR: [{ branchId: q.branchId }, { branchId: null }] } : {}),
            ...(q.from ? { endsOn: { gte: toDate(q.from) } } : {}),
          },
          orderBy: [{ startsOn: "asc" }, { createdAt: "asc" }],
        })
      ).map(closureOut),
    }));
  }

  createClosure(a: TenantAuth, d: ClosureCreate) {
    return this.change(a, "closures", "closure.create", async (tx) => {
      if (d.branchId) await this.branch(tx, a.tenantId, d.branchId);
      const c = await tx.closure.create({ data: { tenantId: a.tenantId, branchId: d.branchId ?? null, startsOn: toDate(d.startsOn), endsOn: toDate(d.endsOn), reason: d.reason ?? null } });
      return { out: closureOut(c), entityId: c.id };
    });
  }

  updateClosure(a: TenantAuth, id: string, d: ClosureUpdate) {
    return this.change(a, "closures", "closure.update", async (tx) => {
      const c = await tx.closure.findFirst({ where: { tenantId: a.tenantId, id, deletedAt: null } });
      if (!c) throw notFound("Closure");
      if (d.branchId) await this.branch(tx, a.tenantId, d.branchId);
      // Only one end may have changed: check the order against the stored other end.
      const startsOn = d.startsOn ?? fromDate(c.startsOn);
      const endsOn = d.endsOn ?? fromDate(c.endsOn);
      const days = Math.round((toDate(endsOn).getTime() - toDate(startsOn).getTime()) / 86_400_000);
      if (days < 0) throw invalid("VALIDATION_ERROR", "Ends before it starts", "endsOn");
      if (days >= CLOSURE_MAX_DAYS) throw invalid("VALIDATION_ERROR", `At most ${CLOSURE_MAX_DAYS} days`, "endsOn");
      const next = await tx.closure.update({
        where: { id: c.id },
        data: {
          startsOn: toDate(startsOn),
          endsOn: toDate(endsOn),
          ...(d.branchId !== undefined ? { branchId: d.branchId } : {}),
          ...(d.reason !== undefined ? { reason: d.reason } : {}),
        },
      });
      return { out: closureOut(next), entityId: c.id };
    });
  }

  removeClosure(a: TenantAuth, id: string) {
    return this.change(a, "closures", "closure.delete", async (tx) => {
      const n = await tx.closure.updateMany({ where: { tenantId: a.tenantId, id, deletedAt: null }, data: { deletedAt: new Date() } });
      if (!n.count) throw notFound("Closure");
      return { out: undefined, entityId: id };
    });
  }

  /* ---------------- booking policy ---------------- */

  bookingSettings(a: TenantAuth) {
    return this.tx(a, async (tx) => {
      const s = await tx.bookingSettings.findUnique({ where: { tenantId: a.tenantId } });
      if (!s) return BOOKING_DEFAULTS;
      const { id: _id, tenantId: _t, createdAt: _c, updatedAt: _u, depositValue, ...rest } = s;
      return { ...rest, depositValue: depositValue.toFixed(2) };
    });
  }

  saveBookingSettings(a: TenantAuth, d: BookingSettingsInput) {
    return this.change(a, "booking", "booking_settings.update", async (tx) => {
      const data = { ...d, depositValue: new Prisma.Decimal(d.depositMode === "none" || d.depositMode === "full" ? "0" : d.depositValue), termsText: d.termsText ?? null, googleReviewUrl: d.googleReviewUrl };
      const s = await tx.bookingSettings.upsert({ where: { tenantId: a.tenantId }, create: { tenantId: a.tenantId, ...data }, update: data });
      const { id: _id, tenantId: _t, createdAt: _c, updatedAt: _u, depositValue, ...rest } = s;
      return { out: { ...rest, depositValue: depositValue.toFixed(2) }, entityId: s.id };
    });
  }

  /* ---------------- receipts ---------------- */

  private static readonly RECEIPT_FIELDS = { legalName: true, gstin: true, gstHstNumber: true, qstNumber: true, invoicePrefix: true, receiptHeader: true, receiptFooter: true } as const;

  /** GET /receipt-settings: what every receipt carries. A field left empty prints nothing (prefix: "INV-"). */
  receiptSettings(a: TenantAuth) {
    return this.tx(a, async (tx) => {
      const s = await tx.tenantSettings.findFirst({ where: { tenantId: a.tenantId }, select: SetupService.RECEIPT_FIELDS });
      return s ?? { legalName: null, gstin: null, gstHstNumber: null, qstNumber: null, invoicePrefix: null, receiptHeader: null, receiptFooter: null };
    });
  }

  /** PATCH /receipt-settings: the fields sent change; the others stay. */
  saveReceiptSettings(a: TenantAuth, d: ReceiptSettingsInput) {
    return this.change(a, "receipts", "receipt_settings.update", async (tx) => {
      const data = Object.fromEntries(Object.entries(d).filter(([, v]) => v !== undefined)) as Prisma.TenantSettingsUpdateInput;
      const s = await tx.tenantSettings.upsert({
        where: { tenantId: a.tenantId },
        create: { tenantId: a.tenantId, ...(data as Omit<Prisma.TenantSettingsUncheckedCreateInput, "tenantId">) },
        update: data,
        select: { id: true, ...SetupService.RECEIPT_FIELDS },
      });
      const { id, ...out } = s;
      return { out, entityId: id, diff: d as Prisma.InputJsonValue };
    });
  }

  /* ---------------- tax rates ---------------- */

  listTaxRates(a: TenantAuth) {
    return this.tx(a, async (tx) => ({
      data: (await tx.taxRate.findMany({ where: { tenantId: a.tenantId, deletedAt: null }, orderBy: [{ isDefault: "desc" }, { createdAt: "asc" }] })).map(taxOut),
    }));
  }

  /** Clear the old default(s) this rate is about to take over (under the per-salon lock). */
  private async takeDefaults(tx: Tx, tenantId: string, d: { isDefault?: boolean; isProductDefault?: boolean }, except?: string) {
    if (!d.isDefault && !d.isProductDefault) return;
    await this.lockDefaults(tx, tenantId, "tax");
    const others = { tenantId, ...(except ? { id: { not: except } } : {}) };
    if (d.isDefault) await tx.taxRate.updateMany({ where: { ...others, isDefault: true }, data: { isDefault: false } });
    if (d.isProductDefault) await tx.taxRate.updateMany({ where: { ...others, isProductDefault: true }, data: { isProductDefault: false } });
  }

  createTaxRate(a: TenantAuth, d: TaxRateCreate) {
    return this.change(a, "tax", "tax_rate.create", async (tx) => {
      await this.takeDefaults(tx, a.tenantId, d);
      const t = await tx.taxRate.create({
        data: {
          tenantId: a.tenantId,
          name: d.name,
          rate: new Prisma.Decimal(d.rate),
          components: d.components as unknown as Prisma.InputJsonValue,
          isInclusive: d.isInclusive,
          isDefault: d.isDefault,
          isProductDefault: d.isProductDefault,
        },
      });
      return { out: taxOut(t), entityId: t.id };
    });
  }

  updateTaxRate(a: TenantAuth, id: string, d: TaxRateUpdate) {
    return this.change(a, "tax", "tax_rate.update", async (tx) => {
      await this.takeDefaults(tx, a.tenantId, d, id);
      const t = await tx.taxRate.findFirst({ where: { tenantId: a.tenantId, id, deletedAt: null } });
      if (!t) throw notFound("Tax rate");
      // A rate made of parts changes through its parts, so the receipt lines and the total can't disagree.
      const hasParts = ((t.components ?? []) as unknown[]).length > 0;
      if (d.rate !== undefined && d.components === undefined && hasParts && !new Prisma.Decimal(d.rate).equals(t.rate))
        throw invalid("VALIDATION_ERROR", "This rate is made of parts: change the parts instead", "rate");
      const next = await tx.taxRate.update({
        where: { id: t.id },
        data: {
          ...(d.name !== undefined ? { name: d.name } : {}),
          ...(d.rate !== undefined ? { rate: new Prisma.Decimal(d.rate) } : {}),
          ...(d.components !== undefined ? { components: d.components as unknown as Prisma.InputJsonValue } : {}),
          ...(d.isInclusive !== undefined ? { isInclusive: d.isInclusive } : {}),
          ...(d.isDefault !== undefined ? { isDefault: d.isDefault } : {}),
          ...(d.isProductDefault !== undefined ? { isProductDefault: d.isProductDefault } : {}),
        },
      });
      return { out: taxOut(next), entityId: t.id, diff: d as Prisma.InputJsonValue };
    });
  }

  /**
   * POST /tax-rates/presets: a Canadian salon's rates for its province (PLAN.md §0 "Sales tax"). Services get GST or
   * HST (plus QST in Quebec, and the provincial tax elsewhere only when asked); products get GST or HST plus the
   * provincial tax. Prices are before tax. Rates the salon already has with the same parts are reused, not doubled;
   * they become the defaults for new services and products. The main branch gets the province if it has none.
   */
  applyTaxPreset(a: TenantAuth, d: TaxPresetInput) {
    return this.change(a, "tax", "tax_rate.preset", async (tx) => {
      const tenant = await tx.tenant.findUniqueOrThrow({ where: { id: a.tenantId }, select: { country: true } });
      if (tenant.country !== "CA") throw invalid("VALIDATION_ERROR", "Province rates are for salons in Canada", "province");
      const p = provinceOf(d.province);
      if (!p) throw invalid("VALIDATION_ERROR", "Pick a province or territory", "province");
      const onServices = p.provincial && (p.code === "QC" || d.provincialOnServices) ? [p.federal, p.provincial] : [p.federal];
      const onProducts = p.provincial ? [p.federal, p.provincial] : [p.federal];
      await this.lockDefaults(tx, a.tenantId, "tax");
      const existing = await tx.taxRate.findMany({ where: { tenantId: a.tenantId, deletedAt: null, isInclusive: false } });
      const key = (parts: TaxComponent[]) => parts.map((c) => `${c.code}:${new Prisma.Decimal(c.rate).toString()}`).join("|");
      const rateFor = async (parts: TaxComponent[]) => {
        const same = existing.find((t) => key(partsOf(t)) === key(parts));
        if (same) return same.id;
        const sum = parts.reduce((s, c) => s.plus(new Prisma.Decimal(c.rate)), new Prisma.Decimal(0));
        const t = await tx.taxRate.create({
          data: {
            tenantId: a.tenantId,
            name: parts.map((c) => c.name).join(" + "),
            rate: sum,
            components: parts.map((c) => ({ code: c.code, name: c.name, rate: String(c.rate) })) as unknown as Prisma.InputJsonValue,
            isInclusive: false,
          },
        });
        existing.push(t);
        return t.id;
      };
      const services = await rateFor(onServices);
      const products = await rateFor(onProducts);
      await tx.taxRate.updateMany({ where: { tenantId: a.tenantId, OR: [{ isDefault: true }, { isProductDefault: true }] }, data: { isDefault: false, isProductDefault: false } });
      await tx.taxRate.update({ where: { id: services }, data: { isDefault: true } });
      await tx.taxRate.update({ where: { id: products }, data: { isProductDefault: true } });
      await tx.branch.updateMany({ where: { tenantId: a.tenantId, isDefault: true, deletedAt: null, region: null }, data: { region: p.code } });
      const all = await tx.taxRate.findMany({ where: { tenantId: a.tenantId, deletedAt: null }, orderBy: [{ isDefault: "desc" }, { createdAt: "asc" }] });
      return { out: { data: all.map(taxOut), services, products }, entityId: services, diff: { province: p.code, provincialOnServices: d.provincialOnServices } };
    });
  }

  /** Services and products using a removed rate fall back to "no tax set" rather than pointing at a deleted rate. */
  removeTaxRate(a: TenantAuth, id: string) {
    return this.change(a, "tax", "tax_rate.delete", async (tx) => {
      const n = await tx.taxRate.updateMany({ where: { tenantId: a.tenantId, id, deletedAt: null }, data: { deletedAt: new Date(), isDefault: false, isProductDefault: false } });
      if (!n.count) throw notFound("Tax rate");
      await tx.service.updateMany({ where: { tenantId: a.tenantId, taxRateId: id }, data: { taxRateId: null } });
      await tx.product.updateMany({ where: { tenantId: a.tenantId, taxRateId: id }, data: { taxRateId: null } });
      return { out: undefined, entityId: id };
    });
  }
}
