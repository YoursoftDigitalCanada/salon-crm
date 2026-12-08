// Phase 16 (Dev B): the super-admin's billing actions on a salon — suspend / lift, change plan, extend the trial —
// done by billing (Dev A's BillingService: its rules are tested in its own specs) and reached only through /admin:
// platform admins only (anyone else 404), an unknown salon 404, input checked, and each change audited on the salon
// with the admin as the one who did it.
import { createPrisma, type PrismaClient } from "@salon/db";
import { call, DEMO, type Harness, loginAs, openHarness, register, setDemoPasswords } from "./support";

let h: Harness;
let platform: PrismaClient;
let admin: string;
let adminId: string;
const q = async (sql: string, params: unknown[] = []) => (await h.owner.query(sql, params)).rows;

async function salon() {
  const o = await register(h);
  const tenantId = (await q("SELECT m.tenant_id FROM memberships m JOIN users u ON u.id = m.user_id WHERE u.email = $1", [o.email]))[0].tenant_id as string;
  return { ...o, tenantId };
}

beforeAll(async () => {
  h = await openHarness({ DATABASE_PLATFORM_URL: process.env.TEST_PLATFORM_URL! });
  platform = createPrisma({ url: process.env.TEST_PLATFORM_URL!, poolMax: 2 });
  await setDemoPasswords(h);
  const hash = (await h.prisma.user.findFirstOrThrow({ where: { email: DEMO.users.glowOwner } })).passwordHash;
  await h.prisma.user.updateMany({ where: { email: DEMO.platformAdmin }, data: { passwordHash: hash } });
  admin = await loginAs(h, DEMO.platformAdmin);
  adminId = (await h.prisma.user.findFirstOrThrow({ where: { email: DEMO.platformAdmin } })).id;
  // The admin's rate-limit buckets start empty (other admin spec files ran just before, in the same minute).
  await h.redis.del(`bf:admin:${adminId}`, `bf:admin-impersonate:${adminId}`);
});
afterAll(async () => {
  await platform?.$disconnect();
  await h?.close();
});

const audits = (tenantId: string, action: string) => platform.auditLog.findMany({ where: { tenantId, action }, orderBy: { createdAt: "asc" } });

describe("admin billing actions", () => {
  it("extends a salon's trial: from its current end, audited with the admin", async () => {
    const s = await salon();
    const before = (await q("SELECT trial_ends_at FROM tenants WHERE id = $1", [s.tenantId]))[0].trial_ends_at as Date;
    const r = await call(h, "PATCH", `/admin/tenants/${s.tenantId}/trial`, { token: admin, body: { days: 7 } });
    expect(r.status).toBe(200);
    const after = (await q("SELECT trial_ends_at, status FROM tenants WHERE id = $1", [s.tenantId]))[0];
    expect(new Date(after.trial_ends_at).getTime() - new Date(before).getTime()).toBe(7 * 86_400_000);
    expect(r.body).toMatchObject({ tenantId: s.tenantId, status: "trial", trialEndsAt: new Date(after.trial_ends_at).toISOString() });
    const rows = await audits(s.tenantId, "admin.billing.trial_extended");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ userId: adminId, impersonatorId: null, entity: "tenant", entityId: s.tenantId });
    for (const days of [0, 366, 1.5, "7"]) expect((await call(h, "PATCH", `/admin/tenants/${s.tenantId}/trial`, { token: admin, body: { days } })).status).toBe(400);
  });

  it("suspends with a reason and lifts it; the salon's owner can't do either", async () => {
    const s = await salon();
    expect((await call(h, "PATCH", `/admin/tenants/${s.tenantId}/status`, { token: s.token, body: { status: "suspended" } })).status).toBe(404);
    const off = await call(h, "PATCH", `/admin/tenants/${s.tenantId}/status`, { token: admin, body: { status: "suspended", reason: "Chargeback fraud" } });
    expect(off.status).toBe(200);
    expect(off.body.status).toBe("suspended");
    expect((await q("SELECT status FROM tenants WHERE id = $1", [s.tenantId]))[0].status).toBe("suspended");
    const on = await call(h, "PATCH", `/admin/tenants/${s.tenantId}/status`, { token: admin, body: { status: "active" } });
    expect(on.body.status).toBe("trial");
    const rows = await audits(s.tenantId, "admin.billing.status_changed");
    expect(rows.map((r) => [r.userId, r.diff])).toEqual([
      [adminId, { status: { from: "trial", to: "suspended" }, reason: "Chargeback fraud" }],
      [adminId, { status: { from: "suspended", to: "trial" } }],
    ]);
    // Only suspend / lift: billing never sets cancelled (or anything else) from here.
    for (const body of [{ status: "cancelled" }, { status: "read_only" }, { status: "suspended", reason: "x" }]) {
      expect((await call(h, "PATCH", `/admin/tenants/${s.tenantId}/status`, { token: admin, body })).status).toBe(400);
    }
  });

  it("changes a salon's plan (no subscription: at once); an unknown plan is 404", async () => {
    const s = await salon();
    const r = await call(h, "PATCH", `/admin/tenants/${s.tenantId}/plan`, { token: admin, body: { planCode: "solo" } });
    expect(r.status).toBe(200);
    expect((await q("SELECT p.code FROM tenants t JOIN plans p ON p.id = t.plan_id WHERE t.id = $1", [s.tenantId]))[0].code).toBe("solo");
    expect((await audits(s.tenantId, "admin.billing.plan_changed"))[0]).toMatchObject({ userId: adminId, entityId: s.tenantId });
    const bad = await call(h, "PATCH", `/admin/tenants/${s.tenantId}/plan`, { token: admin, body: { planCode: "nope" } });
    expect([bad.status, bad.body.error?.code]).toEqual([404, "PLAN_NOT_FOUND"]);
  });

  it("reads a salon's billing summary; an unknown salon is 404 everywhere", async () => {
    const s = await salon();
    const r = await call(h, "GET", `/admin/tenants/${s.tenantId}/billing`, { token: admin });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ tenantId: s.tenantId, status: "trial" });
    const none = "00000000-0000-4000-8000-000000000000";
    for (const [m, p, body] of [
      ["GET", `/admin/tenants/${none}/billing`, undefined],
      ["PATCH", `/admin/tenants/${none}/trial`, { days: 3 }],
      ["PATCH", `/admin/tenants/${none}/status`, { status: "active" }],
      ["PATCH", `/admin/tenants/${none}/plan`, { planCode: "solo" }],
    ] as const) {
      expect((await call(h, m, p, { token: admin, body })).status).toBe(404);
    }
  });
});
