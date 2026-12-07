// Portions adapted from Pronto (MIT), see THIRD_PARTY_NOTICES.md
//
// The public booking page's data (PLAN.md §D, §7 "Public"): Pronto's `app/book/[slug]/page.tsx` loads the salon, its active
// services, its staff and its hours by slug for the booking form; this is the same, through the tenant lookups (§4).
import { Inject, Injectable, NotFoundException } from "@nestjs/common";
import { type PrismaClient, tenantByHost, tenantBySlug, withTenant } from "@salon/db";
import type { AvailabilityQuery } from "@salon/shared";
import type { Env } from "../../env";
import { ENV, PRISMA } from "../../infra/infra.module";
import { AvailabilityService } from "../appointments/availability.service";

const gone = () =>
  new NotFoundException({ code: "NOT_FOUND", message: "This booking page doesn't exist" });
const notFound = (what: string) =>
  new NotFoundException({ code: "NOT_FOUND", message: `${what} not found` });
/** Salons that may take bookings online: not suspended or cancelled, with the bookings module on. */
const OPEN = ["trial", "active", "past_due", "read_only"];

/**
 * What anyone may see of a salon: no staff phone numbers or emails, no commission, no internal settings. Read-only salons
 * (an unpaid bill) still show their page; booking checks that separately.
 */
@Injectable()
export class PublicService {
  constructor(
    @Inject(PRISMA) private readonly prisma: PrismaClient,
    @Inject(ENV) private readonly env: Env,
    private readonly slots: AvailabilityService,
  ) {}

  /** The salon behind a slug ("glow-studio") or a verified custom domain, if it takes bookings online. */
  async tenantOf(slugOrHost: string): Promise<{ id: string; status: string }> {
    const id = slugOrHost.includes(".")
      ? await tenantByHost(this.prisma, slugOrHost)
      : await tenantBySlug(this.prisma, slugOrHost);
    if (!id) throw gone();
    const t = await withTenant(this.prisma, id, (tx) =>
      tx.tenant.findFirst({
        where: { id, deletedAt: null },
        select: { id: true, status: true, enabledModules: true },
      }),
    );
    if (!t || !OPEN.includes(t.status) || !t.enabledModules.includes("bookings")) throw gone();
    return { id: t.id, status: t.status };
  }

  /** GET /public/:slug: the salon page and everything the booking form needs. */
  async page(slug: string) {
    const { id: tenantId, status } = await this.tenantOf(slug);
    return withTenant(this.prisma, tenantId, async (tx) => {
      const t = await tx.tenant.findUniqueOrThrow({
        where: { id: tenantId },
        select: {
          name: true,
          slug: true,
          businessType: true,
          logoUrl: true,
          brandColor: true,
          currency: true,
          timezone: true,
          locale: true,
          country: true,
        },
      });
      const settings = await tx.bookingSettings.findFirst({ where: { tenantId } });
      const branches = await tx.branch.findMany({
        where: { tenantId, deletedAt: null, isActive: true },
        orderBy: [{ isDefault: "desc" }, { createdAt: "asc" }],
        select: {
          id: true,
          name: true,
          address: true,
          city: true,
          lat: true,
          lng: true,
          phone: true,
          timezone: true,
          isDefault: true,
        },
      });
      const hours = await tx.businessHour.findMany({
        where: { tenantId, branchId: { in: branches.map((b) => b.id) } },
        orderBy: { weekday: "asc" },
      });
      const services = await tx.service.findMany({
        where: { tenantId, deletedAt: null, isActive: true, onlineBookable: true },
        orderBy: [{ sort: "asc" }, { name: "asc" }],
        select: {
          id: true,
          name: true,
          description: true,
          durationMin: true,
          price: true,
          priceType: true,
          capacity: true,
          imageUrl: true,
          categoryId: true,
          depositOverride: true,
        },
      });
      const offered = await tx.staffService.findMany({
        where: {
          tenantId,
          serviceId: { in: services.map((s) => s.id) },
          staff: { deletedAt: null, isActive: true, isBookable: true },
        },
        select: { staffId: true, serviceId: true, priceOverride: true, durationOverride: true },
      });
      const staff = await tx.staff.findMany({
        where: {
          tenantId,
          deletedAt: null,
          isActive: true,
          isBookable: true,
          id: { in: [...new Set(offered.map((o) => o.staffId))] },
        },
        orderBy: [{ sort: "asc" }, { name: "asc" }],
        select: {
          id: true,
          name: true,
          title: true,
          bio: true,
          avatarUrl: true,
          color: true,
          branchId: true,
        },
      });
      const categories = await tx.serviceCategory.findMany({
        where: {
          tenantId,
          deletedAt: null,
          id: { in: services.flatMap((s) => (s.categoryId ? [s.categoryId] : [])) },
        },
        orderBy: [{ sort: "asc" }, { name: "asc" }],
        select: { id: true, name: true },
      });
      const shown = new Set(staff.map((s) => s.id));
      return {
        salon: { ...t, takesBookings: status !== "read_only" },
        branches: branches.map((b) => ({
          ...b,
          hours: hours
            .filter((h) => h.branchId === b.id)
            .map((h) => ({
              weekday: h.weekday,
              isClosed: h.isClosed,
              openTime: h.openTime,
              closeTime: h.closeTime,
              breakStart: h.breakStart,
              breakEnd: h.breakEnd,
            })),
        })),
        categories,
        services: services
          // A service nobody bookable does can't be booked online: leave it off.
          .filter((s) => offered.some((o) => o.serviceId === s.id && shown.has(o.staffId)))
          .map(({ depositOverride, ...s }) => ({
            ...s,
            price: s.price.toString(),
            hasDepositOverride: depositOverride != null,
            staff: offered
              .filter((o) => o.serviceId === s.id && shown.has(o.staffId))
              .map((o) => ({
                id: o.staffId,
                price: (o.priceOverride ?? s.price).toString(),
                durationMin: o.durationOverride ?? s.durationMin,
              })),
          })),
        staff,
        booking: {
          allowAnyStaff: settings?.allowAnyStaff ?? true,
          requireOtp: settings?.requireOtp ?? false,
          minNoticeMin: settings?.minNoticeMin ?? 60,
          maxAdvanceDays: settings?.maxAdvanceDays ?? 60,
          slotIntervalMin: settings?.slotIntervalMin ?? 15,
          cancelWindowH: settings?.cancelWindowH ?? 4,
          rescheduleWindowH: settings?.rescheduleWindowH ?? 4,
          depositMode: settings?.depositMode ?? "none",
          depositValue: (settings?.depositValue ?? 0).toString(),
          waitlistEnabled: settings?.waitlistEnabled ?? true,
          termsText: settings?.termsText ?? null,
        },
      };
    });
  }

  /** GET /public/:slug/availability: free times for online booking (the salon's notice and how-far-ahead rules apply). */
  async availability(slug: string, q: AvailabilityQuery) {
    const { id: tenantId } = await this.tenantOf(slug);
    await withTenant(this.prisma, tenantId, async (tx) => {
      const services = await tx.service.count({
        where: {
          tenantId,
          id: { in: q.serviceIds },
          deletedAt: null,
          isActive: true,
          onlineBookable: true,
        },
      });
      if (services !== new Set(q.serviceIds).size) throw notFound("Service");
      if (q.staffId !== "any") {
        const s = await tx.staff.count({
          where: { tenantId, id: q.staffId, deletedAt: null, isActive: true, isBookable: true },
        });
        if (!s) throw notFound("Staff member");
      } else {
        const settings = await tx.bookingSettings.findFirst({
          where: { tenantId },
          select: { allowAnyStaff: true },
        });
        if (settings && !settings.allowAnyStaff) throw notFound("Staff member");
      }
      if (q.branchId) {
        const b = await tx.branch.count({
          where: { tenantId, id: q.branchId, deletedAt: null, isActive: true },
        });
        if (!b) throw notFound("Branch");
      }
    });
    return this.slots.findFor(tenantId, q, q.staffId, "online");
  }
}
