import type { PrismaClient } from "../../generated/client";
import { TenantDb, withTenant, type Tx } from "../tenant";

/** Fixed ids so tests and E2E can address the demo salons directly. */
export const DEMO = {
  glow: { id: "0b6f1a52-6f0e-4c39-9a51-1f0a8c0e0001", slug: "glow-studio" },
  urban: { id: "0b6f1a52-6f0e-4c39-9a51-1f0a8c0e0002", slug: "urban-edge" },
  users: {
    glowOwner: "glow.owner@demo.test",
    urbanOwner: "urban.owner@demo.test",
    multi: "multi.salon@demo.test",
  },
  /**
   * Phase 16: a platform admin for local development (users.is_platform_admin; the super-admin panel at /admin). No
   * salon and, like the demo users, no password: tests set one, a developer uses "Forgot password" (mail is captured).
   */
  platformAdmin: "platform.admin@demo.test",
} as const;

export interface DemoTenantIds {
  tenantId: string;
  branchId: string;
  staffIds: string[];
  serviceIds: string[];
  groupServiceId: string;
  clientIds: string[];
  productId: string;
  deviceId: string;
  appointmentId: string;
  saleId: string;
}

export interface DemoIds {
  glow: DemoTenantIds;
  urban: DemoTenantIds;
  userIds: Record<keyof typeof DEMO.users, string>;
  platformAdminId: string;
}

interface TenantSpec {
  id: string;
  slug: string;
  name: string;
  city: string;
  country: string;
  currency: string;
  timezone: string;
  tax: { name: string; rate: string; inclusive: boolean };
  staff: { name: string; title: string; color: string }[];
  services: { cat: string; name: string; duration: number; price: string; bufferAfter?: number; capacity?: number; sac?: string }[];
  clients: { first: string; last?: string; phone: string; email?: string }[];
  product: { name: string; sku: string; price: string };
  devicePrefix: string;
}

const SPECS: Record<"glow" | "urban", TenantSpec> = {
  glow: {
    ...DEMO.glow,
    name: "Glow Studio",
    city: "Bengaluru",
    country: "IN",
    currency: "INR",
    timezone: "Asia/Kolkata",
    tax: { name: "GST 18%", rate: "18", inclusive: true },
    staff: [
      { name: "Priya Sharma", title: "Senior Stylist", color: "#e11d48" },
      { name: "Arjun Mehta", title: "Barber", color: "#2563eb" },
      { name: "Kavya Nair", title: "Nail Artist", color: "#16a34a" },
    ],
    services: [
      { cat: "Hair", name: "Women's Haircut", duration: 45, price: "800.00", bufferAfter: 10, sac: "999721" },
      { cat: "Hair", name: "Men's Haircut", duration: 30, price: "400.00", sac: "999721" },
      { cat: "Hair", name: "Global Hair Colour", duration: 120, price: "3500.00", bufferAfter: 15, sac: "999721" },
      { cat: "Nails", name: "Gel Manicure", duration: 60, price: "1200.00", sac: "999722" },
      { cat: "Workshops", name: "Bridal Makeup Workshop", duration: 90, price: "2500.00", capacity: 4, sac: "999729" },
    ],
    clients: [
      { first: "Ananya", last: "Iyer", phone: "+919876543210", email: "ananya@example.com" },
      { first: "रोहन", last: "वर्मा", phone: "+919812345678" },
      { first: "Sneha", last: "Reddy", phone: "+919900112233", email: "sneha@example.com" },
    ],
    product: { name: "Argan Repair Shampoo 300ml", sku: "SHP-ARG-300", price: "650.00" },
    devicePrefix: "BLR1-",
  },
  urban: {
    ...DEMO.urban,
    name: "Urban Edge Barbers",
    city: "Toronto",
    country: "CA",
    currency: "CAD",
    timezone: "America/Toronto",
    tax: { name: "HST 13%", rate: "13", inclusive: false },
    staff: [
      { name: "Marcus Lee", title: "Master Barber", color: "#9333ea" },
      { name: "Sofia Rossi", title: "Stylist", color: "#ea580c" },
    ],
    services: [
      { cat: "Cuts", name: "Skin Fade", duration: 40, price: "45.00", bufferAfter: 5 },
      { cat: "Cuts", name: "Beard Trim", duration: 20, price: "25.00" },
      { cat: "Cuts", name: "Cut & Beard", duration: 60, price: "65.00", bufferAfter: 5 },
      { cat: "Classes", name: "Grooming Basics Class", duration: 60, price: "30.00", capacity: 6 },
    ],
    clients: [
      { first: "Liam", last: "O'Connor", phone: "+14165550101", email: "liam@example.com" },
      { first: "Zoë", last: "Tremblay", phone: "+14165550102" },
    ],
    product: { name: "Matte Clay 85g", sku: "CLY-MAT-85", price: "28.00" },
    devicePrefix: "TOR1-",
  },
};

/** Indian financial year label (Apr–Mar), e.g. 2026-12-07 -> "2026-27". Used for GST invoice series. */
export function financialYear(d: Date): string {
  const y = d.getUTCFullYear();
  const start = d.getUTCMonth() >= 3 ? y : y - 1;
  return `${start}-${String((start + 1) % 100).padStart(2, "0")}`;
}

async function seedTenantData(tx: Tx, spec: TenantSpec, ownerUserId: string): Promise<DemoTenantIds> {
  const tenantId = spec.id;
  const branch = await tx.branch.create({
    data: { tenantId, name: `${spec.name} — ${spec.city}`, city: spec.city, timezone: spec.timezone, isDefault: true },
  });
  for (let weekday = 0; weekday < 7; weekday++) {
    await tx.businessHour.create({
      data: {
        tenantId,
        branchId: branch.id,
        weekday,
        isClosed: weekday === 0,
        openTime: weekday === 0 ? null : "10:00",
        closeTime: weekday === 0 ? null : "20:00",
      },
    });
  }
  await tx.bookingSettings.create({ data: { tenantId } });
  await tx.tenantSettings.create({
    data: { tenantId, legalName: spec.name, stateCode: spec.country === "IN" ? "29" : null, invoicePrefix: spec.devicePrefix },
  });
  const tax = await tx.taxRate.create({
    data: { tenantId, name: spec.tax.name, rate: spec.tax.rate, isInclusive: spec.tax.inclusive, isDefault: true },
  });

  const staffIds: string[] = [];
  for (const [i, s] of spec.staff.entries()) {
    const st = await tx.staff.create({
      data: { tenantId, branchId: branch.id, name: s.name, title: s.title, color: s.color, sort: i, commissionServicePct: "10" },
    });
    staffIds.push(st.id);
    for (let weekday = 1; weekday <= 6; weekday++) {
      await tx.staffShift.create({ data: { tenantId, staffId: st.id, weekday, startTime: "10:00", endTime: "19:00", breakStart: "14:00", breakEnd: "14:30" } });
    }
  }

  const cats = new Map<string, string>();
  const serviceIds: string[] = [];
  let groupServiceId = "";
  for (const [i, s] of spec.services.entries()) {
    let catId = cats.get(s.cat);
    if (!catId) {
      catId = (await tx.serviceCategory.create({ data: { tenantId, name: s.cat, sort: cats.size } })).id;
      cats.set(s.cat, catId);
    }
    const svc = await tx.service.create({
      data: {
        tenantId,
        categoryId: catId,
        name: s.name,
        durationMin: s.duration,
        bufferAfterMin: s.bufferAfter ?? 0,
        price: s.price,
        capacity: s.capacity ?? 1,
        taxRateId: tax.id,
        sacCode: s.sac ?? null,
        sort: i,
      },
    });
    serviceIds.push(svc.id);
    if ((s.capacity ?? 1) > 1) groupServiceId = svc.id;
    for (const staffId of staffIds) await tx.staffService.create({ data: { tenantId, staffId, serviceId: svc.id } });
  }

  const clientIds: string[] = [];
  for (const c of spec.clients) {
    const cl = await tx.client.create({
      data: {
        tenantId,
        firstName: c.first,
        lastName: c.last ?? null,
        phoneE164: c.phone,
        email: c.email ?? null,
        source: "seed",
        optInWhatsapp: true,
      },
    });
    clientIds.push(cl.id);
  }
  const vip = await tx.tag.create({ data: { tenantId, name: "VIP", color: "#f59e0b" } });
  await tx.clientTag.create({ data: { tenantId, clientId: clientIds[0]!, tagId: vip.id } });

  for (const [i, [name, kind]] of ([["New", "open"], ["Contacted", "open"], ["Interested", "open"], ["Booked", "won"], ["Lost", "lost"]] as const).entries()) {
    await tx.leadStage.create({ data: { tenantId, name, kind, sort: i } });
  }

  const productCat = await tx.productCategory.create({ data: { tenantId, name: "Retail" } });
  const product = await tx.product.create({
    data: { tenantId, categoryId: productCat.id, name: spec.product.name, sku: spec.product.sku, sellPrice: spec.product.price, costPrice: "0", hsnCode: spec.country === "IN" ? "330510" : null, taxRateId: tax.id },
  });
  await tx.stockMovement.create({ data: { tenantId, productId: product.id, branchId: branch.id, qtyChange: "24", reason: "purchase", note: "Opening stock" } });

  const device = await tx.posDevice.create({ data: { tenantId, branchId: branch.id, name: "Front desk", deviceCode: "FD-1" } });
  await tx.invoiceSeries.create({
    data: { tenantId, branchId: branch.id, deviceId: device.id, fy: financialYear(new Date()), prefix: spec.devicePrefix },
  });

  // One upcoming appointment tomorrow at 11:00 UTC, and one paid sale for the first client.
  const start = new Date();
  start.setUTCDate(start.getUTCDate() + 1);
  start.setUTCHours(11, 0, 0, 0);
  const firstSvc = spec.services[0]!;
  const end = new Date(start.getTime() + firstSvc.duration * 60_000);
  const ref = await TenantDb.nextCounter(tx, "appointment_ref");
  const appt = await tx.appointment.create({
    data: {
      tenantId,
      branchId: branch.id,
      clientId: clientIds[0]!,
      refCode: `A${String(ref).padStart(5, "0")}`,
      source: "online",
      startsAt: start,
      endsAt: end,
      createdBy: ownerUserId,
    },
  });
  await tx.appointmentItem.create({
    data: { tenantId, appointmentId: appt.id, serviceId: serviceIds[0]!, staffId: staffIds[0]!, startsAt: start, endsAt: end, price: firstSvc.price, durationMin: firstSvc.duration },
  });

  // Numbered as the till numbers sales (SalesService.invoiceNo: the salon's `invoice` counter and invoice prefix), so the
  // salon's first sale at the till is the next number, not this one again.
  const invoiceNo = `${spec.devicePrefix}${String(await TenantDb.nextCounter(tx, "invoice")).padStart(6, "0")}`;
  const sale = await tx.sale.create({
    data: {
      tenantId,
      branchId: branch.id,
      deviceId: device.id,
      invoiceNo,
      clientId: clientIds[0]!,
      status: "paid",
      subtotal: spec.product.price,
      total: spec.product.price,
      paidTotal: spec.product.price,
      closedAt: new Date(),
    },
  });
  await tx.saleItem.create({
    data: { tenantId, saleId: sale.id, itemType: "product", refId: product.id, name: spec.product.name, unitPrice: spec.product.price, total: spec.product.price },
  });
  await tx.payment.create({ data: { tenantId, saleId: sale.id, method: "upi", amount: spec.product.price, status: "succeeded" } });

  return { tenantId, branchId: branch.id, staffIds, serviceIds, groupServiceId, clientIds, productId: product.id, deviceId: device.id, appointmentId: appt.id, saleId: sale.id };
}

/**
 * Wipe and recreate the two demo salons. `admin` must bypass RLS (app_admin): it creates tenants, users and
 * memberships. Tenant data is written through `app` (app_user) inside withTenant, so the seed itself proves RLS
 * accepts correctly scoped writes.
 */
export async function seedDemo(admin: PrismaClient, app: PrismaClient): Promise<DemoIds> {
  // Demo data (and a platform admin with a known email) never goes into a production database (Phase 16 review).
  if (process.env.NODE_ENV === "production") throw new Error("The demo seed refuses to run with NODE_ENV=production");
  await admin.tenant.deleteMany({ where: { id: { in: [DEMO.glow.id, DEMO.urban.id] } } });
  // The platform admin is kept (upserted below), not deleted: its impersonation sessions in other salons keep it
  // (impersonation_sessions → users is NO ACTION: who acted as whom is never erased with a user).
  await admin.user.deleteMany({ where: { email: { in: Object.values(DEMO.users) } } });

  const userIds = {} as Record<keyof typeof DEMO.users, string>;
  for (const [key, email] of Object.entries(DEMO.users) as [keyof typeof DEMO.users, string][]) {
    const name = key === "glowOwner" ? "Meera Kapoor" : key === "urbanOwner" ? "Daniel Brooks" : "Asha Multi";
    userIds[key] = (await admin.user.create({ data: { email, name, emailVerifiedAt: new Date() } })).id;
  }
  const platformAdminId = (
    await admin.user.upsert({
      where: { email: DEMO.platformAdmin },
      create: { email: DEMO.platformAdmin, name: "Platform Admin", emailVerifiedAt: new Date(), isPlatformAdmin: true },
      update: { name: "Platform Admin", isPlatformAdmin: true, deletedAt: null },
    })
  ).id;

  for (const key of ["glow", "urban"] as const) {
    const s = SPECS[key];
    await admin.tenant.create({
      data: { id: s.id, slug: s.slug, name: s.name, country: s.country, currency: s.currency, timezone: s.timezone, status: "active" },
    });
    await admin.membership.create({ data: { tenantId: s.id, userId: userIds[key === "glow" ? "glowOwner" : "urbanOwner"], role: "owner" } });
    await admin.membership.create({ data: { tenantId: s.id, userId: userIds.multi, role: key === "glow" ? "manager" : "receptionist" } });
  }

  const glow = await withTenant(app, DEMO.glow.id, (tx) => seedTenantData(tx, SPECS.glow, userIds.glowOwner), { timeout: 60_000 });
  const urban = await withTenant(app, DEMO.urban.id, (tx) => seedTenantData(tx, SPECS.urban, userIds.urbanOwner), { timeout: 60_000 });
  // Phase 15: build the clients report's lifetime view (rpt.client_visits) for the seeded salons, as stats.rebuild would.
  await admin.$queryRaw`SELECT app_rpt_refresh()`;
  return { glow, urban, userIds, platformAdminId };
}
