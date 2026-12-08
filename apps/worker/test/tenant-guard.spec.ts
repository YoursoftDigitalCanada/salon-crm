// Phase 17 review (item 17, D56): a job for a salon that was deleted meanwhile is skipped and logged, not run.
import { createPrisma, type PrismaClient } from "@salon/db";
import { skipDeletedTenants, tenantDeleted } from "../src/tenant-guard";

let admin: PrismaClient;
let app: PrismaClient;
let tenantId: string;

beforeAll(async () => {
  admin = createPrisma({ url: process.env.TEST_ADMIN_URL!, poolMax: 2 });
  app = createPrisma({ url: process.env.TEST_DATABASE_URL!, poolMax: 2 });
  const t = await admin.tenant.create({ data: { name: "Guard Salon", slug: `guard-${Date.now().toString(36)}`, country: "CA", timezone: "America/Toronto", currency: "CAD" } });
  tenantId = t.id;
});
afterAll(async () => {
  await admin.tenant.delete({ where: { id: tenantId } }).catch(() => undefined);
  await Promise.all([admin.$disconnect(), app.$disconnect()]);
});

describe("worker: jobs of deleted salons", () => {
  it("runs a live salon's job, skips (and logs) a deleted salon's, and runs jobs that name no salon", async () => {
    const ran: unknown[] = [];
    const logs: string[] = [];
    const run = skipDeletedTenants(app, "push", async (job: { id?: string; name?: string; data: unknown }) => (ran.push(job.data), "done"), (m) => logs.push(m));
    expect(await run({ id: "1", name: "send", data: { tenantId } })).toBe("done");
    await admin.tenant.update({ where: { id: tenantId }, data: { deletedAt: new Date() } });
    expect(await tenantDeleted(app, tenantId)).toBe(true);
    expect(await run({ id: "2", name: "send", data: { tenantId } })).toEqual({ skipped: "tenant_deleted" });
    expect(logs.join("\n")).toMatch(new RegExp(`push job send 2 skipped: salon ${tenantId} is deleted`));
    expect(await run({ id: "3", name: "dial", data: { kind: "dial" } })).toBe("done");
    expect(ran).toEqual([{ tenantId }, { kind: "dial" }]);
    await admin.tenant.update({ where: { id: tenantId }, data: { deletedAt: null } });
    expect(await tenantDeleted(app, tenantId)).toBe(false);
  });
});
