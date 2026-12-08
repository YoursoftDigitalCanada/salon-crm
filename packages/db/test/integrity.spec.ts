// Database-enforced business rules: no double booking (incl. buffers, group capacity, concurrency),
// gap-free counters and invoice numbers, derived stock/client stats, checks and uniqueness.
import { PG } from "../src/errors";
import { DEMO, financialYear } from "../src/seed/demo";
import { TenantDb, withTenant, type Tx } from "../src/tenant";
import { at, closeHarness, expectPgError, openHarness, type Harness } from "./support";

let h: Harness;
beforeAll(async () => {
  h = await openHarness();
});
afterAll(() => closeHarness(h));

const A = DEMO.glow.id;
const B = DEMO.urban.id;

/** A fresh day far in the future so tests never collide with each other or the seed. */
let dayOffset = 30;
function freshDay(): Date {
  const d = new Date(Date.UTC(2027, 0, 1, 9, 0, 0));
  d.setUTCDate(d.getUTCDate() + dayOffset++);
  return d;
}

async function book(
  tx: Tx,
  t: { tenantId: string; branchId: string; clientId: string },
  item: { serviceId: string; staffId: string; start: Date; minutes: number; status?: "confirmed" | "cancelled" | "no_show" },
) {
  const ref = await TenantDb.nextCounter(tx, "appointment_ref");
  const end = at(item.start, item.minutes);
  const appt = await tx.appointment.create({
    data: { tenantId: t.tenantId, branchId: t.branchId, clientId: t.clientId, refCode: `T${ref}`, startsAt: item.start, endsAt: end },
  });
  return tx.appointmentItem.create({
    data: {
      tenantId: t.tenantId,
      appointmentId: appt.id,
      serviceId: item.serviceId,
      staffId: item.staffId,
      startsAt: item.start,
      endsAt: end,
      durationMin: item.minutes,
      status: item.status ?? "confirmed",
    },
  });
}

function glowCtx() {
  return { tenantId: A, branchId: h.ids.glow.branchId, clientId: h.ids.glow.clientIds[0]! };
}

describe("no double booking", () => {
  // glow services: [0] Women's Haircut 45m + 10m buffer after, [1] Men's Haircut 30m no buffer, [4] workshop capacity 4
  it("rejects an overlapping item for the same staff member", async () => {
    const d = freshDay();
    const s = h.ids.glow;
    await withTenant(h.app, A, (tx) => book(tx, glowCtx(), { serviceId: s.serviceIds[1]!, staffId: s.staffIds[0]!, start: d, minutes: 30 }));
    await expectPgError(
      withTenant(h.app, A, (tx) => book(tx, glowCtx(), { serviceId: s.serviceIds[1]!, staffId: s.staffIds[0]!, start: at(d, 15), minutes: 30 })),
      PG.exclusionViolation,
    );
  });

  it("allows back-to-back items (end == next start) and other staff at the same time", async () => {
    const d = freshDay();
    const s = h.ids.glow;
    await withTenant(h.app, A, async (tx) => {
      await book(tx, glowCtx(), { serviceId: s.serviceIds[1]!, staffId: s.staffIds[0]!, start: d, minutes: 30 });
      await book(tx, glowCtx(), { serviceId: s.serviceIds[1]!, staffId: s.staffIds[0]!, start: at(d, 30), minutes: 30 });
      await book(tx, glowCtx(), { serviceId: s.serviceIds[1]!, staffId: s.staffIds[1]!, start: d, minutes: 30 });
    });
  });

  it("counts the service's buffer time as blocked", async () => {
    const d = freshDay();
    const s = h.ids.glow;
    const first = await withTenant(h.app, A, (tx) => book(tx, glowCtx(), { serviceId: s.serviceIds[0]!, staffId: s.staffIds[0]!, start: d, minutes: 45 }));
    const range = await h.owner.query(`SELECT lower(blocked_range) AS lo, upper(blocked_range) AS hi FROM appointment_items WHERE id = $1`, [first.id]);
    expect(new Date(range.rows[0].hi).getTime() - new Date(range.rows[0].lo).getTime()).toBe(55 * 60_000);
    // Starts 5 min after the 45-min service ends: inside the 10-min clean-up buffer.
    await expectPgError(
      withTenant(h.app, A, (tx) => book(tx, glowCtx(), { serviceId: s.serviceIds[1]!, staffId: s.staffIds[0]!, start: at(d, 50), minutes: 30 })),
      PG.exclusionViolation,
    );
    // Exactly at the end of the buffer is fine.
    await withTenant(h.app, A, (tx) => book(tx, glowCtx(), { serviceId: s.serviceIds[1]!, staffId: s.staffIds[0]!, start: at(d, 55), minutes: 30 }));
  });

  it("frees the slot when an item is cancelled, marked no-show or soft-deleted", async () => {
    const s = h.ids.glow;
    for (const how of ["cancelled", "no_show", "deleted"] as const) {
      const d = freshDay();
      const item = await withTenant(h.app, A, (tx) => book(tx, glowCtx(), { serviceId: s.serviceIds[1]!, staffId: s.staffIds[2]!, start: d, minutes: 30 }));
      await withTenant(h.app, A, (tx) =>
        tx.appointmentItem.update({ where: { id: item.id }, data: how === "deleted" ? { deletedAt: new Date() } : { status: how } }),
      );
      await withTenant(h.app, A, (tx) => book(tx, glowCtx(), { serviceId: s.serviceIds[1]!, staffId: s.staffIds[2]!, start: d, minutes: 30 }));
    }
  });

  it("re-checks when an item is moved onto a taken slot", async () => {
    const d = freshDay();
    const s = h.ids.glow;
    await withTenant(h.app, A, (tx) => book(tx, glowCtx(), { serviceId: s.serviceIds[1]!, staffId: s.staffIds[0]!, start: d, minutes: 30 }));
    const other = await withTenant(h.app, A, (tx) => book(tx, glowCtx(), { serviceId: s.serviceIds[1]!, staffId: s.staffIds[0]!, start: at(d, 120), minutes: 30 }));
    await expectPgError(
      withTenant(h.app, A, (tx) => tx.appointmentItem.update({ where: { id: other.id }, data: { startsAt: at(d, 10), endsAt: at(d, 40) } })),
      PG.exclusionViolation,
    );
  });

  it("rejects an item that ends before it starts, or has zero length", async () => {
    const d = freshDay();
    const s = h.ids.glow;
    await expectPgError(withTenant(h.app, A, (tx) => book(tx, glowCtx(), { serviceId: s.serviceIds[1]!, staffId: s.staffIds[0]!, start: d, minutes: 0 })), PG.checkViolation);
    await expectPgError(withTenant(h.app, A, (tx) => book(tx, glowCtx(), { serviceId: s.serviceIds[1]!, staffId: s.staffIds[0]!, start: d, minutes: -30 })), PG.checkViolation);
  });

  it("lets exactly one of 12 concurrent bookings for the same slot succeed", async () => {
    const d = freshDay();
    const s = h.ids.glow;
    const results = await Promise.allSettled(
      Array.from({ length: 12 }, () =>
        withTenant(h.app, A, (tx) => book(tx, glowCtx(), { serviceId: s.serviceIds[1]!, staffId: s.staffIds[1]!, start: d, minutes: 30 })),
      ),
    );
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const codes = results.filter((r): r is PromiseRejectedResult => r.status === "rejected").map((r) => (r.reason as { meta?: { driverAdapterError?: { cause?: { originalCode?: string } } } }).meta?.driverAdapterError?.cause?.originalCode);
    expect(new Set(codes)).toEqual(new Set([PG.exclusionViolation]));
  });

  it("group service: up to capacity share the slot, then it is full; concurrency respects capacity", async () => {
    const s = h.ids.glow; // workshop capacity 4
    const d = freshDay();
    for (let i = 0; i < 4; i++) {
      await withTenant(h.app, A, (tx) => book(tx, glowCtx(), { serviceId: s.groupServiceId, staffId: s.staffIds[0]!, start: d, minutes: 90 }));
    }
    await expectPgError(
      withTenant(h.app, A, (tx) => book(tx, glowCtx(), { serviceId: s.groupServiceId, staffId: s.staffIds[0]!, start: d, minutes: 90 })),
      PG.exclusionViolation,
    );
    const d2 = freshDay();
    const results = await Promise.allSettled(
      Array.from({ length: 9 }, () =>
        withTenant(h.app, A, (tx) => book(tx, glowCtx(), { serviceId: s.groupServiceId, staffId: s.staffIds[1]!, start: d2, minutes: 90 })),
      ),
    );
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(4);
  });

  it("the same staff/time in another tenant never conflicts (constraint is per tenant)", async () => {
    const d = freshDay();
    const u = h.ids.urban;
    const ctxB = { tenantId: B, branchId: u.branchId, clientId: u.clientIds[0]! };
    await withTenant(h.app, B, (tx) => book(tx, ctxB, { serviceId: u.serviceIds[1]!, staffId: u.staffIds[0]!, start: d, minutes: 20 }));
    await withTenant(h.app, A, (tx) => book(tx, glowCtx(), { serviceId: h.ids.glow.serviceIds[1]!, staffId: h.ids.glow.staffIds[0]!, start: d, minutes: 30 }));
  });

  it("stores times across a DST change exactly (Toronto, 2027-03-14)", async () => {
    const u = h.ids.urban;
    const ctxB = { tenantId: B, branchId: u.branchId, clientId: u.clientIds[0]! };
    // 01:30 EST = 06:30Z; clocks jump 02:00 -> 03:00; a 60-min service ends at 03:30 EDT = 07:30Z.
    const start = new Date("2027-03-14T06:30:00Z");
    const item = await withTenant(h.app, B, (tx) => book(tx, ctxB, { serviceId: u.serviceIds[2]!, staffId: u.staffIds[1]!, start, minutes: 60 }));
    const r = await h.owner.query(
      `SELECT to_char(starts_at AT TIME ZONE 'America/Toronto', 'HH24:MI') AS s, to_char(ends_at AT TIME ZONE 'America/Toronto', 'HH24:MI') AS e FROM appointment_items WHERE id = $1`,
      [item.id],
    );
    expect(r.rows[0]).toEqual({ s: "01:30", e: "03:30" });
    // Wall clock 03:00 EDT = 07:00Z is inside the item (+5 min buffer): blocked.
    await expectPgError(
      withTenant(h.app, B, (tx) => book(tx, ctxB, { serviceId: u.serviceIds[1]!, staffId: u.staffIds[1]!, start: new Date("2027-03-14T07:00:00Z"), minutes: 20 })),
      PG.exclusionViolation,
    );
  });
});

describe("counters and invoice numbers", () => {
  it("hands out 40 concurrent counter values with no gaps or duplicates", async () => {
    const key = `test_${Date.now()}`;
    const vals = await Promise.all(Array.from({ length: 40 }, () => withTenant(h.app, A, (tx) => TenantDb.nextCounter(tx, key))));
    expect(vals.map(Number).sort((x, y) => x - y)).toEqual(Array.from({ length: 40 }, (_, i) => i + 1));
  });

  it("keeps counters separate per tenant", async () => {
    const key = `iso_${Date.now()}`;
    expect(await withTenant(h.app, A, (tx) => TenantDb.nextCounter(tx, key))).toBe(1n);
    expect(await withTenant(h.app, A, (tx) => TenantDb.nextCounter(tx, key))).toBe(2n);
    expect(await withTenant(h.app, B, (tx) => TenantDb.nextCounter(tx, key))).toBe(1n);
  });

  it("a rolled-back transaction does not burn a number", async () => {
    const key = `rb_${Date.now()}`;
    await withTenant(h.app, A, (tx) => TenantDb.nextCounter(tx, key));
    await expect(withTenant(h.app, A, async (tx) => { await TenantDb.nextCounter(tx, key); throw new Error("abort"); })).rejects.toThrow("abort");
    expect(await withTenant(h.app, A, (tx) => TenantDb.nextCounter(tx, key))).toBe(2n);
  });

  it("issues gap-free GST invoice numbers per device under concurrency", async () => {
    const fy = financialYear(new Date());
    const nums = await Promise.all(
      Array.from({ length: 25 }, () => withTenant(h.app, A, (tx) => TenantDb.nextInvoiceNo(tx, h.ids.glow.deviceId, fy))),
    );
    // The seed numbers its sale from the till's counter (below), so this series starts at 000001.
    expect(nums.sort()).toEqual(Array.from({ length: 25 }, (_, i) => `BLR1-${String(i + 1).padStart(6, "0")}`));
  });

  it("numbers the demo sale from the till's invoice counter, so the salon's first sale at the till gets the next number", async () => {
    const [sale] = await withTenant(h.app, A, (tx) => tx.sale.findMany({ select: { invoiceNo: true } }));
    expect(sale!.invoiceNo).toBe("BLR1-000001");
    expect(await withTenant(h.app, A, (tx) => TenantDb.nextCounter(tx, "invoice"))).toBe(2n);
  });

  it("returns null for a missing series and cannot use another tenant's device", async () => {
    expect(await withTenant(h.app, A, (tx) => TenantDb.nextInvoiceNo(tx, h.ids.glow.deviceId, "1999-00"))).toBeNull();
    expect(await withTenant(h.app, B, (tx) => TenantDb.nextInvoiceNo(tx, h.ids.glow.deviceId, financialYear(new Date())))).toBeNull();
  });

  it.each([
    ["2027-03-31T12:00:00Z", "2026-27"],
    ["2027-04-01T00:00:00Z", "2027-28"],
    ["2028-02-29T12:00:00Z", "2027-28"],
    ["2099-12-31T00:00:00Z", "2099-00"],
  ])("financialYear(%s) = %s", (iso, fy) => {
    expect(financialYear(new Date(iso))).toBe(fy);
  });
});

describe("derived data", () => {
  it("stock level follows the movement ledger, including negative stock", async () => {
    const g = h.ids.glow;
    await withTenant(h.app, A, async (tx) => {
      await tx.stockMovement.create({ data: { tenantId: A, productId: g.productId, branchId: g.branchId, qtyChange: "-30", reason: "sale" } });
      await tx.stockMovement.create({ data: { tenantId: A, productId: g.productId, branchId: g.branchId, qtyChange: "0.5", reason: "adjustment" } });
    });
    const lvl = await withTenant(h.app, A, (tx) => tx.stockLevel.findFirst({ where: { productId: g.productId } }));
    expect(lvl?.qty.toString()).toBe("-5.5");
  });

  it("client stats are recomputed when a sale is paid, refunded, reassigned or deleted", async () => {
    const g = h.ids.glow;
    const [c1, c2] = [g.clientIds[1]!, g.clientIds[2]!];
    const stats = (id: string) => withTenant(h.app, A, (tx) => tx.client.findUniqueOrThrow({ where: { id }, select: { visitsCount: true, totalSpent: true } }));
    const sale = await withTenant(h.app, A, (tx) =>
      tx.sale.create({ data: { tenantId: A, branchId: g.branchId, clientId: c1, status: "open", total: "1999.99" } }),
    );
    expect(await stats(c1)).toMatchObject({ visitsCount: 0 });
    await withTenant(h.app, A, (tx) => tx.sale.update({ where: { id: sale.id }, data: { status: "paid", closedAt: new Date() } }));
    let s1 = await stats(c1);
    expect([s1.visitsCount, s1.totalSpent.toString()]).toEqual([1, "1999.99"]);
    await withTenant(h.app, A, (tx) => tx.sale.update({ where: { id: sale.id }, data: { status: "refunded" } }));
    s1 = await stats(c1);
    expect([s1.visitsCount, s1.totalSpent.toString()]).toEqual([0, "0"]);
    await withTenant(h.app, A, (tx) => tx.sale.update({ where: { id: sale.id }, data: { status: "paid", clientId: c2 } }));
    expect((await stats(c1)).visitsCount).toBe(0);
    expect((await stats(c2)).visitsCount).toBe(1);
    await withTenant(h.app, A, (tx) => tx.sale.delete({ where: { id: sale.id } }));
    expect((await stats(c2)).visitsCount).toBe(0);
  });

  it("updated_at moves on raw SQL updates too", async () => {
    const id = h.ids.glow.clientIds[0]!;
    const before = (await h.owner.query(`SELECT updated_at FROM clients WHERE id = $1`, [id])).rows[0].updated_at as Date;
    await h.owner.query(`SELECT pg_sleep(0.02)`);
    await withTenant(h.app, A, (tx) => tx.$executeRaw`UPDATE clients SET notes = 'raw' WHERE id = ${id}::uuid`);
    const after = (await h.owner.query(`SELECT updated_at FROM clients WHERE id = $1`, [id])).rows[0].updated_at as Date;
    expect(after.getTime()).toBeGreaterThan(before.getTime());
  });
});

describe("checks and uniqueness", () => {
  it("one client per phone per salon; the same phone is fine in another salon or after soft delete", async () => {
    const phone = "+919876543210"; // glow client 0
    await expectPgError(withTenant(h.app, A, (tx) => tx.client.create({ data: { tenantId: A, firstName: "Dup", phoneE164: phone } })), PG.uniqueViolation);
    await withTenant(h.app, B, (tx) => tx.client.create({ data: { tenantId: B, firstName: "Same phone", phoneE164: phone } }));
    const tmp = await withTenant(h.app, A, (tx) => tx.client.create({ data: { tenantId: A, firstName: "Temp", phoneE164: "+919000000001" } }));
    await withTenant(h.app, A, (tx) => tx.client.update({ where: { id: tmp.id }, data: { deletedAt: new Date() } }));
    await withTenant(h.app, A, (tx) => tx.client.create({ data: { tenantId: A, firstName: "Reuse", phoneE164: "+919000000001" } }));
  });

  it("SKU is unique per salon, but blank SKUs never collide", async () => {
    await withTenant(h.app, A, async (tx) => {
      await tx.product.create({ data: { tenantId: A, name: "No SKU 1", sku: "" } });
      await tx.product.create({ data: { tenantId: A, name: "No SKU 2", sku: "" } });
      await tx.product.create({ data: { tenantId: A, name: "Null SKU", sku: null } });
    });
    await expectPgError(withTenant(h.app, A, (tx) => tx.product.create({ data: { tenantId: A, name: "Dup", sku: "SHP-ARG-300" } })), PG.uniqueViolation);
    await withTenant(h.app, B, (tx) => tx.product.create({ data: { tenantId: B, name: "Other salon", sku: "SHP-ARG-300" } }));
  });

  it("only one default branch per salon", async () => {
    await expectPgError(withTenant(h.app, A, (tx) => tx.branch.create({ data: { tenantId: A, name: "Second", isDefault: true } })), PG.uniqueViolation);
    await withTenant(h.app, A, (tx) => tx.branch.create({ data: { tenantId: A, name: "Second", isDefault: false } }));
  });

  it.each([
    ["negative service price", (tx: Tx): Promise<unknown> => tx.service.create({ data: { tenantId: A, name: "x", durationMin: 30, price: "-1" } })],
    ["zero-minute service", (tx: Tx): Promise<unknown> => tx.service.create({ data: { tenantId: A, name: "x", durationMin: 0 } })],
    ["zero capacity", (tx: Tx): Promise<unknown> => tx.service.create({ data: { tenantId: A, name: "x", durationMin: 30, capacity: 0 } })],
    ["percent coupon over 100", (tx: Tx): Promise<unknown> => tx.coupon.create({ data: { tenantId: A, code: "BIG", type: "percent", value: "101" } })],
    ["weekday 7", (tx: Tx): Promise<unknown> => tx.businessHour.create({ data: { tenantId: A, branchId: h.ids.glow.branchId, weekday: 7 } })],
    ["review rating 6", (tx: Tx): Promise<unknown> => tx.review.create({ data: { tenantId: A, clientId: h.ids.glow.clientIds[0]!, rating: 6 } })],
    ["zero payment", (tx: Tx): Promise<unknown> => tx.payment.create({ data: { tenantId: A, saleId: h.ids.glow.saleId, method: "cash", amount: "0" } })],
    ["tax rate 150%", (tx: Tx): Promise<unknown> => tx.taxRate.create({ data: { tenantId: A, name: "bad", rate: "150" } })],
  ])("rejects %s", async (_name, fn) => {
    await expectPgError(withTenant(h.app, A, fn), PG.checkViolation);
  });

  it.each([["UPPER"], ["a"], ["-x-"], ["has space"], ["x".repeat(49)]])("rejects tenant slug %j", async (slug) => {
    await expectPgError(h.admin.tenant.create({ data: { name: "Bad", slug } }), PG.checkViolation);
  });

  it("round-trips unicode names and money with paise precision", async () => {
    const c = await withTenant(h.app, A, (tx) =>
      tx.client.create({ data: { tenantId: A, firstName: "श्रेया", lastName: "O'Brien-Ñúñez 👩‍🎤", phoneE164: "+919000000077" } }),
    );
    expect(c.firstName).toBe("श्रेया");
    expect(c.lastName).toBe("O'Brien-Ñúñez 👩‍🎤");
    const hindi = await withTenant(h.app, A, (tx) => tx.client.findFirst({ where: { firstName: "रोहन" } }));
    expect(hindi?.lastName).toBe("वर्मा");
    const svc = await withTenant(h.app, A, (tx) => tx.service.create({ data: { tenantId: A, name: "Rounding", durationMin: 15, price: "0.005" } }));
    expect(svc.price.toString()).toBe("0.01");
  });

  it("keeps a knowledge embedding in its chunk's salon (the key includes the salon)", async () => {
    const kb = await h.admin.knowledgeBase.create({ data: { tenantId: A, name: "KB integrity" } });
    const doc = await h.admin.knowledgeDocument.create({ data: { tenantId: A, knowledgeBaseId: kb.id, title: "Hours", sourceType: "crm" } });
    const chunk = await h.admin.knowledgeChunk.create({ data: { tenantId: A, documentId: doc.id, ordinal: 0, content: "Open 10 to 7" } });
    const vec = `[${Array.from({ length: 1536 }, () => "0.1").join(",")}]`;
    // Another salon's embedding on salon A's chunk: refused by the database itself (the tenant-aware key that
    // app_secure_all() adds to every tenant table), not only by RLS.
    await expect(h.owner.query(`INSERT INTO knowledge_embeddings (tenant_id, chunk_id, model, dimensions, embedding) VALUES ($1, $2, 'm', 1536, $3::vector)`, [B, chunk.id, vec])).rejects.toThrow(/violates foreign key constraint "tfk_/);
    await h.owner.query(`INSERT INTO knowledge_embeddings (tenant_id, chunk_id, model, dimensions, embedding) VALUES ($1, $2, 'm', 1536, $3::vector)`, [A, chunk.id, vec]);
    // Deleting the chunk takes its embedding with it.
    await h.admin.knowledgeChunk.delete({ where: { id: chunk.id } });
    expect((await h.owner.query(`SELECT count(*)::int AS n FROM knowledge_embeddings WHERE chunk_id = $1`, [chunk.id])).rows[0].n).toBe(0);
    await h.admin.knowledgeBase.delete({ where: { id: kb.id } });
  });
});
