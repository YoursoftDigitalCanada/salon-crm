// Phase 16 (Dev B): the super-admin API (PLAN.md §2A "Super-admin", §4 "Super-admin", §6 Admin row). Every /admin
// route answers only platform admins (users.is_platform_admin) with 2FA on: a salon owner, a member, a new account, a
// visitor, a bad or expired token all get 404 (QA, Phase 16: the panel's existence isn't revealed); every admin action is audited; the platform connection reads across salons while the app's own role
// still sees one salon at a time.
import { JwtService } from "@nestjs/jwt";
import { createPrisma, type PrismaClient } from "@salon/db";
import { FEATURE_FLAGS, featureOn } from "@salon/shared";
import { call, DEMO, type Harness, loginAs, openHarness, register, setDemoPasswords } from "./support";

let h: Harness;
let platform: PrismaClient;
let admin: string;
let adminId: string;
let glowOwner: string;
let multi: string;

const GLOW = DEMO.glow.id;
const URBAN = DEMO.urban.id;

/** Every admin route (method, path) with a body that would pass validation. */
const ROUTES: Array<[method: "GET" | "POST" | "PATCH" | "DELETE", path: string, body?: unknown]> = [
  ["GET", "/admin/me"],
  ["GET", "/admin/tenants"],
  ["GET", `/admin/tenants/${GLOW}`],
  ["PATCH", `/admin/tenants/${GLOW}/flags`, { flags: { early_access: true } }],
  ["GET", "/admin/flags"],
  ["GET", "/admin/plans"],
  ["PATCH", "/admin/plans/00000000-0000-4000-8000-000000000000", { name: "Renamed plan" }],
  ["POST", "/admin/plans", { code: "zz_never", name: "Never made", currency: "CAD", monthlyPrice: 1, limits: {} }],
  ["GET", "/admin/tenants/00000000-0000-4000-8000-000000000000/billing"],
  ["PATCH", "/admin/tenants/00000000-0000-4000-8000-000000000000/status", { status: "suspended", reason: "abuse" }],
  ["PATCH", "/admin/tenants/00000000-0000-4000-8000-000000000000/plan", { planCode: "solo" }],
  ["PATCH", "/admin/tenants/00000000-0000-4000-8000-000000000000/trial", { days: 7 }],
  ["POST", `/admin/tenants/${GLOW}/impersonate`, { reason: "support ticket 1" }],
  ["GET", "/admin/impersonations"],
  ["POST", "/admin/impersonations/00000000-0000-4000-8000-000000000000/stop"],
  ["GET", "/admin/metrics"],
  ["GET", "/admin/usage"],
  ["GET", "/admin/announcements"],
  ["POST", "/admin/announcements", { title: "t", body: "b", startsAt: new Date().toISOString() }],
  ["PATCH", "/admin/announcements/00000000-0000-4000-8000-000000000000", { title: "x" }],
  ["DELETE", "/admin/announcements/00000000-0000-4000-8000-000000000000"],
  ["GET", "/admin/audit"],
];

beforeAll(async () => {
  h = await openHarness({ DATABASE_PLATFORM_URL: process.env.TEST_PLATFORM_URL! });
  platform = createPrisma({ url: process.env.TEST_PLATFORM_URL!, poolMax: 2 });
  await setDemoPasswords(h);
  await h.prisma.user.updateMany({ where: { email: DEMO.platformAdmin }, data: { passwordHash: (await h.prisma.user.findFirstOrThrow({ where: { email: DEMO.users.glowOwner } })).passwordHash } });
  admin = await loginAs(h, DEMO.platformAdmin);
  adminId = (await h.prisma.user.findFirstOrThrow({ where: { email: DEMO.platformAdmin } })).id;
  // The admin's rate-limit buckets start empty (other admin spec files ran just before, in the same minute).
  await h.redis.del(`bf:admin:${adminId}`, `bf:admin-impersonate:${adminId}`);
  glowOwner = await loginAs(h, DEMO.users.glowOwner, GLOW);
  multi = await loginAs(h, DEMO.users.multi, GLOW);
});
afterAll(async () => {
  await platform?.$disconnect();
  await h?.close();
});

describe("who may use /admin", () => {
  // Changed in Phase 16 review (QA item 1, coordinator's decision): a visitor got 401 here; the brief says 404.
  it("a visitor, and any bad, forged or expired token, gets 404 on every admin route", async () => {
    const claims = JSON.parse(Buffer.from(admin.split(".")[1]!, "base64url").toString()) as Record<string, unknown>;
    const jwt = h.app.get(JwtService);
    const expired = await jwt.signAsync({ ...claims, exp: Math.floor(Date.now() / 1000) - 60, iat: Math.floor(Date.now() / 1000) - 120 }, { secret: h.env.JWT_ACCESS_SECRET, algorithm: "HS256" });
    const forged = await jwt.signAsync({ sub: claims.sub, sid: claims.sid, tid: null, typ: "access" }, { secret: "not-the-secret-0123456789abcdef0123456789", algorithm: "HS256" });
    for (const token of [undefined, "not.a.token.at.all", expired, forged]) {
      for (const [m, p, body] of ROUTES) {
        const r = await call(h, m, p, { body, ...(token ? { token } : {}) });
        expect([m, p, r.status, r.body?.error?.code]).toEqual([m, p, 404, "NOT_FOUND"]);
      }
    }
  });

  it("a platform admin without 2FA is refused every admin route (403 ADMIN_2FA_REQUIRED) until it is on", async () => {
    const before = (await h.owner.query(`SELECT totp_secret_enc FROM users WHERE id = $1`, [adminId])).rows[0].totp_secret_enc as string;
    await h.owner.query(`UPDATE users SET totp_secret_enc = NULL WHERE id = $1`, [adminId]);
    try {
      for (const [m, p, body] of ROUTES.slice(0, 3)) {
        const r = await call(h, m, p, { token: admin, body });
        expect([m, p, r.status, r.body?.error?.code]).toEqual([m, p, 403, "ADMIN_2FA_REQUIRED"]);
      }
    } finally {
      await h.owner.query(`UPDATE users SET totp_secret_enc = $2 WHERE id = $1`, [adminId, before]);
    }
    expect((await call(h, "GET", "/admin/me", { token: admin })).status).toBe(200);
  });

  it("non-admins are never counted against the admin rate limit (they get 404 before it)", async () => {
    const owner = (await h.prisma.user.findFirstOrThrow({ where: { email: DEMO.users.glowOwner }, select: { id: true } })).id;
    await h.redis.del(`bf:admin:${owner}`);
    await call(h, "GET", "/admin/me", { token: glowOwner });
    expect(await h.redis.keys(`bf:admin:${owner}*`)).toEqual([]);
  });

  it("a salon owner, a manager and a brand-new account get 404 on every admin route, and nothing changes", async () => {
    const fresh = (await register(h)).token;
    const flagsBefore = (await platform.tenant.findUniqueOrThrow({ where: { id: GLOW }, select: { featureFlags: true } })).featureFlags;
    const auditBefore = await platform.auditLog.count({ where: { action: { startsWith: "admin." } } });
    for (const token of [glowOwner, multi, fresh]) {
      for (const [m, p, body] of ROUTES) {
        const r = await call(h, m, p, { token, body });
        expect([m, p, r.status, r.body?.error?.code]).toEqual([m, p, 404, "NOT_FOUND"]);
      }
    }
    expect((await platform.tenant.findUniqueOrThrow({ where: { id: GLOW }, select: { featureFlags: true } })).featureFlags).toEqual(flagsBefore);
    expect(await platform.auditLog.count({ where: { action: { startsWith: "admin." } } })).toBe(auditBefore);
    expect(await platform.impersonationSession.count({ where: { adminUserId: { not: adminId } } })).toBe(0);
  });

  it("the session says who is a platform admin (the dashboard shows the Admin pages only to them)", async () => {
    const me = await call(h, "GET", "/me", { token: admin });
    expect(me.body.user.isPlatformAdmin).toBe(true);
    expect(me.body.tenant).toBeNull();
    expect((await call(h, "GET", "/me", { token: glowOwner })).body.user.isPlatformAdmin).toBe(false);
    expect((await call(h, "GET", "/admin/me", { token: admin })).body).toEqual({ userId: adminId, platformAdmin: true });
  });

  it("the flag is read fresh: a demoted admin is refused at once", async () => {
    await h.prisma.user.update({ where: { id: adminId }, data: { isPlatformAdmin: false } });
    try {
      expect((await call(h, "GET", "/admin/tenants", { token: admin })).status).toBe(404);
    } finally {
      await h.prisma.user.update({ where: { id: adminId }, data: { isPlatformAdmin: true } });
    }
    expect((await call(h, "GET", "/admin/tenants", { token: admin })).status).toBe(200);
  });

  it("is rate-limited per user, like the auth routes", async () => {
    await h.redis.set(`bf:admin:${adminId}`, "300", "EX", 60);
    try {
      const r = await call(h, "GET", "/admin/tenants", { token: admin });
      expect(r.status).toBe(429);
      expect(r.body.error.code).toBe("RATE_LIMITED");
      expect(Number(r.headers["retry-after"])).toBeGreaterThan(0);
    } finally {
      await h.redis.del(`bf:admin:${adminId}`);
    }
  });

  it("without DATABASE_PLATFORM_URL the routes are refused (503) for admins and still hidden (404) from others", async () => {
    const h2 = await openHarness({ DATABASE_PLATFORM_URL: "" });
    try {
      const a2 = await loginAs(h2, DEMO.platformAdmin);
      const o2 = await loginAs(h2, DEMO.users.glowOwner, GLOW);
      for (const [m, p, body] of ROUTES) {
        const r = await call(h2, m, p, { token: a2, body });
        expect([m, p, r.status, r.body?.error?.code]).toEqual([m, p, 503, "ADMIN_DISABLED"]);
        expect((await call(h2, m, p, { token: o2, body })).status).toBe(404);
      }
    } finally {
      await h2.close();
    }
  });
});

describe("salons", () => {
  it("lists newest first and finds a salon by name, slug, owner email or owner phone, with a status filter", async () => {
    await h.prisma.user.updateMany({ where: { email: DEMO.users.glowOwner }, data: { phone: "+91 98450-12345" } });
    const byName = await call(h, "GET", "/admin/tenants?q=glow", { token: admin });
    expect(byName.status).toBe(200);
    expect(byName.body.data.map((t: { id: string }) => t.id)).toContain(GLOW);
    expect(byName.body.data.map((t: { id: string }) => t.id)).not.toContain(URBAN);
    const glow = byName.body.data.find((t: { id: string }) => t.id === GLOW);
    // Members: the salon's active memberships (other spec files add people to the demo salon, so counted, not fixed).
    const activeMembers = await platform.membership.count({ where: { tenantId: GLOW, status: "active" } });
    expect(activeMembers).toBeGreaterThanOrEqual(2);
    expect(glow).toMatchObject({ slug: DEMO.glow.slug, status: "active", owner: { email: DEMO.users.glowOwner, name: "Meera Kapoor" }, members: activeMembers });
    for (const q of [DEMO.glow.slug, "glow.owner@demo", "98450 12345", "GLOW.OWNER@DEMO.TEST"]) {
      const r = await call(h, "GET", `/admin/tenants?q=${encodeURIComponent(q)}`, { token: admin });
      expect([q, r.body.data.map((t: { id: string }) => t.id)]).toEqual([q, [GLOW]]);
    }
    // The manager's email (not an owner) doesn't find the salon; a wildcard is literal.
    expect((await call(h, "GET", `/admin/tenants?q=${encodeURIComponent("multi.salon@")}`, { token: admin })).body.data).toEqual([]);
    // (Another spec file may have a salon with a real "%" in its name: only such salons may match, never all of them.)
    const pct = (await call(h, "GET", `/admin/tenants?q=${encodeURIComponent("%")}`, { token: admin })).body.data as Array<{ name: string; slug: string; owner: { email: string; phone: string | null } | null }>;
    expect(pct.filter((t) => ![t.name, t.slug, t.owner?.email ?? "", t.owner?.phone ?? ""].some((v) => v.includes("%")))).toEqual([]);
    const suspended = await call(h, "GET", "/admin/tenants?status=suspended", { token: admin });
    expect(suspended.body.data.every((t: { status: string }) => t.status === "suspended")).toBe(true);
    expect((await call(h, "GET", "/admin/tenants?status=nope", { token: admin })).status).toBe(400);
  });

  it("pages with a cursor, every salon once", async () => {
    for (let i = 0; i < 3; i++) await register(h);
    const seen: string[] = [];
    let next: string | null = null;
    do {
      // In the full suite there are hundreds of salons: pages of 2 would pass the admin rate limit, which isn't what
      // this test is about (the limit has its own test).
      await h.redis.del(`bf:admin:${adminId}`);
      const r = await call(h, "GET", `/admin/tenants?limit=2${next ? `&cursor=${next}` : ""}`, { token: admin });
      expect(r.status).toBe(200);
      expect(r.body.data.length).toBeLessThanOrEqual(2);
      seen.push(...r.body.data.map((t: { id: string }) => t.id));
      next = r.body.next;
    } while (next);
    expect(new Set(seen).size).toBe(seen.length);
    expect(seen.length).toBe(await platform.tenant.count({ where: { deletedAt: null } }));
    expect((await call(h, "GET", "/admin/tenants?cursor=bad", { token: admin })).status).toBe(400);
  });

  it("shows one salon: owner, plan, status, trial end, usage, members, flags, recent audit (no password anywhere)", async () => {
    const r = await call(h, "GET", `/admin/tenants/${GLOW}`, { token: admin });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ id: GLOW, name: expect.any(String), status: "active", owner: { email: DEMO.users.glowOwner } });
    expect(r.body).toHaveProperty("plan");
    expect(r.body).toHaveProperty("trialEndsAt");
    expect(r.body).toHaveProperty("subscription");
    expect(r.body.usage).toMatchObject({ voice: { calls: expect.any(Number), minutes: expect.any(Number) }, whatsapp: { chargedMessages: expect.any(Number), charges: expect.any(Array) } });
    // Every member of the salon, with their role (other spec files may have added people: read them from the database).
    const dbMembers = await platform.membership.findMany({ where: { tenantId: GLOW }, select: { role: true, userId: true } });
    const emails = new Map((await platform.user.findMany({ where: { id: { in: dbMembers.map((m) => m.userId) } }, select: { id: true, email: true } })).map((u) => [u.id, u.email]));
    const listed = r.body.members.map((m: { user: { email: string }; role: string }) => [m.user.email, m.role]).sort();
    expect(listed).toEqual(dbMembers.map((m) => [emails.get(m.userId), m.role]).sort());
    expect(listed).toEqual(expect.arrayContaining([[DEMO.users.glowOwner, "owner"], [DEMO.users.multi, "manager"]]));
    expect(r.body.flags.map((f: { key: string }) => f.key)).toEqual(FEATURE_FLAGS.map((f) => f.key));
    expect(Array.isArray(r.body.recentAudit)).toBe(true);
    const text = JSON.stringify(r.body);
    expect(text).not.toMatch(/password|totp|\$argon2/i);
    expect((await call(h, "GET", "/admin/tenants/00000000-0000-4000-8000-000000000000", { token: admin })).status).toBe(404);
    expect((await call(h, "GET", "/admin/tenants/not-a-uuid", { token: admin })).status).toBe(400);
  });
});

describe("audit of every admin action", () => {
  it("a read is audited (admin.viewed, the salon named, not in the salon's own trail)", async () => {
    const before = new Date();
    await call(h, "GET", `/admin/tenants/${GLOW}`, { token: admin });
    // (Only this salon's rows: the database clock can put the previous test's last read just after `before`.)
    const rows = await platform.auditLog.findMany({ where: { userId: adminId, action: "admin.viewed", entityId: GLOW, createdAt: { gte: before } } });
    expect(rows).toEqual([expect.objectContaining({ tenantId: null, entity: "tenant", entityId: GLOW, diff: expect.objectContaining({ route: "/api/v1/admin/tenants/:id" }) })]);
    // A failed read is audited too, with its status (review fix: probing shows).
    const missing = "00000000-0000-4000-8000-00000000abcd";
    expect((await call(h, "GET", `/admin/tenants/${missing}`, { token: admin })).status).toBe(404);
    const failed = await platform.auditLog.findMany({ where: { userId: adminId, action: "admin.viewed", entityId: missing } });
    expect(failed).toEqual([expect.objectContaining({ tenantId: null, diff: expect.objectContaining({ route: "/api/v1/admin/tenants/:id", outcome: 404 }) })]);
    // The salon's activity feed doesn't show the platform's page views.
    const feed = await call(h, "GET", "/activity", { token: glowOwner });
    expect(JSON.stringify(feed.body)).not.toContain("admin.viewed");
  });

  it("feature flags: toggled with the before and after in the salon's audit trail; the helper reads them", async () => {
    const on = await call(h, "PATCH", `/admin/tenants/${URBAN}/flags`, { token: admin, body: { flags: { early_access: true } } });
    expect(on.status).toBe(200);
    expect(on.body.flags.find((f: { key: string }) => f.key === "early_access").enabled).toBe(true);
    let t = await platform.tenant.findUniqueOrThrow({ where: { id: URBAN }, select: { featureFlags: true } });
    expect(featureOn(t.featureFlags, "early_access")).toBe(true);
    const overview = await call(h, "GET", "/admin/flags", { token: admin });
    expect(overview.body.data.find((f: { key: string }) => f.key === "early_access").tenants.map((x: { id: string }) => x.id)).toContain(URBAN);

    const off = await call(h, "PATCH", `/admin/tenants/${URBAN}/flags`, { token: admin, body: { flags: { early_access: false } } });
    expect(off.body.flags.find((f: { key: string }) => f.key === "early_access").enabled).toBe(false);
    t = await platform.tenant.findUniqueOrThrow({ where: { id: URBAN }, select: { featureFlags: true } });
    expect(t.featureFlags).toEqual({});

    const rows = await platform.auditLog.findMany({ where: { tenantId: URBAN, action: "admin.tenant.flags_changed" }, orderBy: { createdAt: "asc" } });
    expect(rows.slice(-2).map((x) => [x.userId, x.impersonatorId, x.diff])).toEqual([
      [adminId, null, { before: {}, after: { early_access: true } }],
      [adminId, null, { before: { early_access: true }, after: {} }],
    ]);
    // Unknown flags and empty changes are refused.
    expect((await call(h, "PATCH", `/admin/tenants/${URBAN}/flags`, { token: admin, body: { flags: { made_up: true } } })).status).toBe(400);
    expect((await call(h, "PATCH", `/admin/tenants/${URBAN}/flags`, { token: admin, body: { flags: {} } })).status).toBe(400);
    expect((await call(h, "PATCH", "/admin/tenants/00000000-0000-4000-8000-000000000000/flags", { token: admin, body: { flags: { early_access: true } } })).status).toBe(404);
  });

  it("plans: every plan with its prices and how many salons are on it (read-only)", async () => {
    const r = await call(h, "GET", "/admin/plans", { token: admin });
    expect(r.status).toBe(200);
    const codes = r.body.data.map((p: { code: string }) => p.code);
    const db = await platform.plan.findMany({ select: { code: true } });
    expect(codes.sort()).toEqual(db.map((p) => p.code).sort());
    for (const p of r.body.data) {
      expect(p).toEqual(expect.objectContaining({ priceMonthly: expect.any(Number), priceYearly: expect.any(Number), currency: expect.any(String), salons: expect.any(Number), paying: expect.any(Number) }));
      expect(p).not.toHaveProperty("providerPlanIds");
    }
    // Plans are created through billing now (createPlan): an empty body is invalid.
    expect((await call(h, "POST", "/admin/plans", { token: admin, body: {} })).status).toBe(400);
  });

  it("plans: create and edit through billing (audited); code, currency and add-on prices can't be edited; unknown → 404", async () => {
    const code = `p16b_${Date.now().toString(36)}`;
    const made = await call(h, "POST", "/admin/plans", { token: admin, body: { code, name: "Dev B test plan", currency: "CAD", monthlyPrice: 12, limits: { staff: 3 }, active: false } });
    expect(made.status).toBe(201);
    expect(made.body.plan).toMatchObject({ code, name: "Dev B test plan", currency: "CAD", priceMonthly: 12, isPublic: false });
    expect(JSON.stringify(made.body)).not.toMatch(/priceId|providerPlanIds/);
    const id = made.body.plan.id as string;
    expect((await call(h, "POST", "/admin/plans", { token: admin, body: { code, name: "Again", currency: "CAD", monthlyPrice: 1, limits: {} } })).body.error.code).toBe("PLAN_CODE_TAKEN");
    // Dev A's review rules: only CAD, USD or INR, and no free price.
    for (const body of [{ code: `${code}_x`, name: "Odd", currency: "XBB", monthlyPrice: 1, limits: {} }, { code: `${code}_y`, name: "Free", currency: "CAD", monthlyPrice: 0, limits: {} }]) {
      expect((await call(h, "POST", "/admin/plans", { token: admin, body })).status).toBe(400);
    }

    const edited = await call(h, "PATCH", `/admin/plans/${id}`, { token: admin, body: { monthlyPrice: 15, name: "Dev B plan, edited" } });
    expect(edited.status).toBe(200);
    expect(edited.body.plan).toMatchObject({ id, priceMonthly: 15, name: "Dev B plan, edited" });
    const listed = (await call(h, "GET", "/admin/plans", { token: admin })).body.data.find((p: { id: string }) => p.id === id);
    expect(listed).toMatchObject({ priceMonthly: 15, subscriptions: { total: 0, onCurrentPrice: 0, grandfathered: 0 } });
    for (const body of [{ currency: "XTS" }, { code: "other" }, { features: { extra: { staff: { price: 1 } } } }, {}]) {
      const r = await call(h, "PATCH", `/admin/plans/${id}`, { token: admin, body });
      expect([JSON.stringify(body), r.status]).toEqual([JSON.stringify(body), 400]);
    }
    expect((await call(h, "PATCH", "/admin/plans/00000000-0000-4000-8000-000000000000", { token: admin, body: { name: "Nobody" } })).status).toBe(404);
    const audit = await platform.auditLog.findMany({ where: { entity: "plan", entityId: id }, orderBy: { createdAt: "asc" }, select: { action: true, userId: true } });
    expect(audit).toEqual([
      { action: "admin.plan.created", userId: adminId },
      { action: "admin.plan.updated", userId: adminId },
    ]);
  });

  it("GET /admin/audit searches across salons by salon, user, action prefix and time, a page at a time", async () => {
    const all = await call(h, "GET", "/admin/audit?action=admin.&limit=200", { token: admin });
    expect(all.status).toBe(200);
    expect(all.body.data.length).toBeGreaterThan(0);
    expect(all.body.data.every((x: { action: string }) => x.action.startsWith("admin."))).toBe(true);
    const urban = await call(h, "GET", `/admin/audit?tenantId=${URBAN}&action=admin.tenant.flags_changed`, { token: admin });
    expect(urban.body.data.length).toBeGreaterThanOrEqual(2);
    expect(urban.body.data[0]).toMatchObject({ tenant: { id: URBAN }, user: { id: adminId }, impersonator: null });
    // A salon's own rows (not the platform's) show too: e.g. the demo owner's sign-ins have no salon, a salon's writes do.
    const glowRows = await call(h, "GET", `/admin/audit?tenantId=${GLOW}`, { token: admin });
    expect(glowRows.body.data.every((x: { tenant: { id: string } | null; entityId: string }) => x.tenant?.id === GLOW || x.entityId === GLOW)).toBe(true);
    const future = await call(h, "GET", `/admin/audit?from=${encodeURIComponent("2099-01-01T00:00:00Z")}`, { token: admin });
    expect(future.body.data).toEqual([]);
    const p1 = await call(h, "GET", "/admin/audit?limit=1", { token: admin });
    const p2 = await call(h, "GET", `/admin/audit?limit=1&cursor=${p1.body.next}`, { token: admin });
    expect(p2.body.data[0].id).not.toBe(p1.body.data[0].id);
    expect((await call(h, "GET", "/admin/audit?action=DROP%20TABLE", { token: admin })).status).toBe(400);
  });
});

describe("the platform role is used only by /admin", () => {
  it("the app's own connection still can't bypass RLS or see another salon", async () => {
    const [me] = await h.prisma.$queryRaw<Array<{ bypass: boolean }>>`SELECT rolbypassrls AS bypass FROM pg_roles WHERE rolname = current_user`;
    expect(me!.bypass).toBe(false);
    const [pf] = await platform.$queryRaw<Array<{ bypass: boolean; role: string }>>`SELECT rolbypassrls AS bypass, current_user::text AS role FROM pg_roles WHERE rolname = current_user`;
    expect(pf).toEqual({ bypass: true, role: "app_platform" });
    expect(await h.prisma.client.count()).toBe(0);
    // After admin reads of both salons, a salon owner still sees only their own clients.
    await call(h, "GET", `/admin/tenants/${URBAN}`, { token: admin });
    const mine = await call(h, "GET", "/clients?limit=100", { token: glowOwner });
    expect(mine.status).toBe(200);
    const urbanIds = new Set((await platform.client.findMany({ where: { tenantId: URBAN }, select: { id: true } })).map((c) => c.id));
    expect(mine.body.data.length).toBeGreaterThan(0);
    expect(mine.body.data.some((c: { id: string }) => urbanIds.has(c.id))).toBe(false);
    const other = [...urbanIds][0]!;
    expect((await call(h, "GET", `/clients/${other}`, { token: glowOwner })).status).toBe(404);
  });
});
