// QA edge cases for Phase 16 (Dev B): the super-admin API (/api/v1/admin/*), impersonation, announcements, feature
// flags, metrics and usage. Checked against Dev B's decisions (p16-devB-decisions.md) and the brief: every /admin route
// is invisible (404) to everyone but a live platform admin; impersonation is short, audited with both people, refused
// on credential / account / platform routes, and dies at once on stop, expiry or a Redis outage; every admin read and
// change is audited (before and after), atomically; search treats its input literally; money is never added across
// currencies. Where the decisions leave behaviour open the test name says "probe" and the comment says why.
import { JwtService } from "@nestjs/jwt";
import { createPrisma, type PrismaClient } from "@salon/db";
import { supportLabel } from "@salon/shared";
import type { Redis } from "ioredis";
import { encrypt } from "../src/common/crypto";
import { REDIS } from "../src/infra/infra.module";
import { AuthService } from "../src/modules/auth/auth.service";
import { call, DEMO, type Harness, joinAs, login, loginAs, openHarness, PASSWORD, register, setDemoPasswords, TEST_TOTP_SECRET } from "./support";

let h: Harness;
let platform: PrismaClient;
let admin: string;
let adminId: string;
let glowOwner: string;
let glowOwnerId: string;
let manager: string;
let staff: { email: string; token: string };
let staffId: string;
/** QA's own salon: members are added here, never to the demo salons (other spec files count those). */
let home: Salon;
/** What this file made, removed in afterAll so the full suite stays order-independent. */
const made = { tenants: [] as string[], admins: [] as string[] };
const SUITE_START = new Date();

const GLOW = DEMO.glow.id;
const URBAN = DEMO.urban.id;
const NIL = "00000000-0000-4000-8000-000000000000";

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- raw rows from the owner connection
const q = async (sql: string, params: unknown[] = []): Promise<any[]> => (await h.owner.query(sql, params)).rows;
const claimsOf = (tok: string) => JSON.parse(Buffer.from(tok.split(".")[1]!, "base64url").toString()) as Record<string, unknown>;
const jwt = new JwtService({});
const forge = (claims: Record<string, unknown>, secret?: string) => jwt.signAsync(claims, { secret: secret ?? h.env.JWT_ACCESS_SECRET, algorithm: "HS256" });
let tagSeq = 0;
const tag = () => `Q16${process.pid.toString(36)}${Date.now().toString(36)}${++tagSeq}`;

/** Admin rate-limit buckets back to empty (this file makes many admin calls in one minute). */
async function fresh(id = adminId) {
  await h.redis.del(`bf:admin:${id}`, `bf:admin-impersonate:${id}`);
}
async function salon(over: Record<string, unknown> = {}) {
  const o = await register(h, over);
  if (o.status !== 201 && o.status !== 200) throw new Error(`register: ${o.status} ${JSON.stringify(o.body)}`);
  const [m] = await q("SELECT m.tenant_id, m.id, m.user_id FROM memberships m JOIN users u ON u.id = m.user_id WHERE u.email = $1", [o.email]);
  made.tenants.push(m.tenant_id as string);
  return { token: o.token as string, email: o.email, tenantId: m.tenant_id as string, userId: m.user_id as string, membershipId: m.id as string };
}
type Salon = Awaited<ReturnType<typeof salon>>;
async function impersonate(tenantId: string, body: Record<string, unknown> = { reason: "QA support ticket" }, token = admin) {
  return call(h, "POST", `/admin/tenants/${tenantId}/impersonate`, { token, body });
}
async function stopImp(tok: string) {
  await call(h, "POST", "/impersonation/stop", { token: tok });
}
/**
 * A second platform admin, with a salon of their own (register, then promote). Platform admins need 2FA on (review
 * fix, ADMIN_2FA_REQUIRED): by default it gets the test TOTP secret, so support's login() completes the code step.
 */
async function promotedAdmin(opts: { twoFactor?: boolean } = {}): Promise<Salon> {
  const s = await salon();
  made.admins.push(s.userId);
  await q("UPDATE users SET is_platform_admin = true, totp_secret_enc = $2 WHERE id = $1", [s.userId, opts.twoFactor === false ? null : encrypt(h.env.ENCRYPTION_KEY, TEST_TOTP_SECRET)]);
  return s;
}

/** Every admin route (method, path) with a body that would pass validation (Dev B's list in admin.spec.ts). */
const ROUTES: Array<[method: "GET" | "POST" | "PATCH" | "DELETE", path: string, body?: unknown]> = [
  ["GET", "/admin/me"],
  ["GET", "/admin/tenants"],
  ["GET", `/admin/tenants/${GLOW}`],
  ["PATCH", `/admin/tenants/${GLOW}/flags`, { flags: { early_access: true } }],
  ["GET", "/admin/flags"],
  ["GET", "/admin/plans"],
  ["GET", `/admin/tenants/${GLOW}/billing`],
  ["PATCH", `/admin/tenants/${NIL}/status`, { status: "suspended", reason: "abuse" }],
  ["PATCH", `/admin/tenants/${NIL}/plan`, { planCode: "solo" }],
  ["PATCH", `/admin/tenants/${NIL}/trial`, { days: 7 }],
  ["POST", `/admin/tenants/${GLOW}/impersonate`, { reason: "support ticket 1" }],
  ["GET", "/admin/impersonations"],
  ["POST", `/admin/impersonations/${NIL}/stop`],
  ["GET", "/admin/metrics"],
  ["GET", "/admin/usage"],
  ["GET", "/admin/announcements"],
  ["POST", "/admin/announcements", { title: "t", body: "b", startsAt: new Date().toISOString() }],
  ["PATCH", `/admin/announcements/${NIL}`, { title: "x" }],
  ["DELETE", `/admin/announcements/${NIL}`],
  ["GET", "/admin/audit"],
];

beforeAll(async () => {
  h = await openHarness({ DATABASE_PLATFORM_URL: process.env.TEST_PLATFORM_URL! });
  platform = createPrisma({ url: process.env.TEST_PLATFORM_URL!, poolMax: 2 });
  await setDemoPasswords(h);
  const hash = (await h.prisma.user.findFirstOrThrow({ where: { email: DEMO.users.glowOwner } })).passwordHash;
  await h.prisma.user.updateMany({ where: { email: DEMO.platformAdmin }, data: { passwordHash: hash } });
  adminId = (await h.prisma.user.findFirstOrThrow({ where: { email: DEMO.platformAdmin } })).id;
  await fresh();
  admin = await loginAs(h, DEMO.platformAdmin);
  glowOwner = await loginAs(h, DEMO.users.glowOwner, GLOW);
  glowOwnerId = (await h.prisma.user.findFirstOrThrow({ where: { email: DEMO.users.glowOwner } })).id;
  manager = await loginAs(h, DEMO.users.multi, GLOW);
  home = await salon({ businessName: `QA16 home ${tag()}` });
  staff = await joinAs(h, home.token, "staff");
  staffId = (await h.prisma.user.findFirstOrThrow({ where: { email: staff.email } })).id;
});
beforeEach(async () => {
  await fresh();
});
afterAll(async () => {
  // Clean-up (coordinator, d): nothing this file made may change another spec's numbers in a shared run.
  if (h) {
    const t = made.tenants;
    const tryQ = (sql: string, params: unknown[] = []) => q(sql, params).catch((e: unknown) => console.warn(`qa16 cleanup: ${String(e)}`));
    // Every session this file started (the demo salons' too: other specs list and count them).
    await tryQ("DELETE FROM impersonation_sessions WHERE admin_user_id = ANY($1::uuid[]) OR tenant_id = ANY($2::uuid[]) OR created_at >= $3", [made.admins, t, SUITE_START]);
    for (const table of ["subscriptions", "platform_invoices", "calls", "wa_cost_days", "wa_message_costs", "usage_counters"]) {
      await tryQ(`DELETE FROM ${table} WHERE tenant_id = ANY($1::uuid[])`, [t]);
    }
    await tryQ("UPDATE tenants SET plan_id = NULL WHERE plan_id IN (SELECT id FROM plans WHERE code LIKE 'qa16\\_%')");
    await tryQ("UPDATE subscriptions SET plan_id = NULL WHERE plan_id IN (SELECT id FROM plans WHERE code LIKE 'qa16\\_%')");
    await tryQ("DELETE FROM plans WHERE code LIKE 'qa16\\_%'");
    for (const id of t) {
      // Hard delete (cascades members, clients…); if something refuses, take it out of every list and metric instead.
      const ok = await q("DELETE FROM tenants WHERE id = $1", [id]).then(
        () => true,
        () => false,
      );
      if (!ok) await tryQ("UPDATE tenants SET deleted_at = now(), name = 'qa16 removed', trial_ends_at = NULL, created_at = '2000-01-01' WHERE id = $1", [id]);
    }
    await tryQ("UPDATE users SET is_platform_admin = false, totp_secret_enc = NULL, deleted_at = now() WHERE id = ANY($1::uuid[])", [made.admins]);
    await tryQ("DELETE FROM announcements WHERE title LIKE '%Q16%' OR (created_at >= $1 AND title IN ('pad', 'v'))", [SUITE_START]);
    // Impersonated writes in the demo salon (the Activity-feed check needs the demo owner's name).
    await tryQ("DELETE FROM clients WHERE tenant_id = $1 AND first_name IN ('Supportmade', 'RedisDown') AND created_at >= $2", [GLOW, SUITE_START]);
    await fresh().catch(() => undefined);
  }
  await platform?.$disconnect();
  await h?.close();
});

// ------------------------------------------------------------------------------------------------------------------
describe("access: every /admin route is invisible to anyone but a live platform admin", () => {
  /** Every route answers the expected status; nothing changes and no admin.* row is written. */
  async function expectHidden(label: string, token: string | undefined, allowed: number[] = [404]) {
    const flagsBefore = (await q("SELECT feature_flags FROM tenants WHERE id = $1", [GLOW]))[0].feature_flags;
    const before = Number((await q("SELECT count(*)::int AS n FROM audit_logs WHERE action LIKE 'admin.%'"))[0].n);
    const sessions = Number((await q("SELECT count(*)::int AS n FROM impersonation_sessions"))[0].n);
    const got: Array<[string, string, number]> = [];
    for (const [m, p, body] of ROUTES) {
      const r = await call(h, m, p, { token, body });
      got.push([m, p, r.status]);
      // Never any admin data, whatever the status.
      expect(JSON.stringify(r.body ?? "")).not.toMatch(/platformAdmin|"owner":\{|salonsByStatus|"mrr"/);
    }
    expect({ label, wrong: got.filter(([, , s]) => !allowed.includes(s)) }).toEqual({ label, wrong: [] });
    expect((await q("SELECT feature_flags FROM tenants WHERE id = $1", [GLOW]))[0].feature_flags).toEqual(flagsBefore);
    expect(Number((await q("SELECT count(*)::int AS n FROM audit_logs WHERE action LIKE 'admin.%'"))[0].n)).toBe(before);
    expect(Number((await q("SELECT count(*)::int AS n FROM impersonation_sessions"))[0].n)).toBe(sessions);
  }

  it("an unknown /admin path is 404: the baseline the real routes must look like", async () => {
    expect((await call(h, "GET", "/admin/no-such-route")).status).toBe(404);
    expect((await call(h, "GET", "/admin/no-such-route", { token: glowOwner })).status).toBe(404);
  });

  it("no token: 404 like an unknown path (brief). Dev B's admin.spec.ts expects 401 here; see report", async () => {
    await expectHidden("no token", undefined);
  });

  it("a salon owner, a manager and a staff member get 404 everywhere", async () => {
    await expectHidden("owner", glowOwner);
    await expectHidden("manager", manager);
    await expectHidden("staff", staff.token);
  });

  it("an impersonation token gets 404 everywhere (like anyone else), and each refusal is audited with outcome 404", async () => {
    // Changed (coordinator b): was [403, 404]; Dev B's fix answers 404 so the panel isn't revealed, still audited.
    const r = await impersonate(GLOW);
    expect(r.status).toBe(201);
    const tok = r.body.accessToken as string;
    const sid = r.body.impersonation.sessionId as string;
    try {
      // The impersonation row itself already exists: the count check is relative to it.
      await expectHidden("impersonation", tok, [404]);
      const rows = await q("SELECT user_id, impersonator_id, diff FROM audit_logs WHERE action = 'impersonation.request' AND entity_id = $1 AND diff->>'route' LIKE '/api/v1/admin%'", [sid]);
      expect(rows.map((x) => x.diff.outcome)).toEqual(ROUTES.map(() => 404));
      for (const x of rows) expect([x.user_id, x.impersonator_id]).toEqual([glowOwnerId, adminId]);
    } finally {
      await stopImp(tok);
    }
  });

  it("a promoted admin without 2FA: 403 ADMIN_2FA_REQUIRED on every /admin route, and nothing changes", async () => {
    // New (coordinator a): platform admins must have TOTP on before the panel answers.
    const a2 = await promotedAdmin({ twoFactor: false });
    const tok = await loginAs(h, a2.email, a2.tenantId);
    await fresh(a2.userId);
    const got: Array<[string, string, number, string | undefined]> = [];
    for (const [m, p, body] of ROUTES) {
      const r = await call(h, m, p, { token: tok, body });
      got.push([m, p, r.status, r.body?.error?.code]);
    }
    expect(got.filter(([, , st, code]) => st !== 403 || code !== "ADMIN_2FA_REQUIRED")).toEqual([]);
    expect(Number((await q("SELECT count(*)::int AS n FROM audit_logs WHERE user_id = $1 AND action LIKE 'admin.%'", [a2.userId]))[0].n)).toBe(0);
    expect(Number((await q("SELECT count(*)::int AS n FROM impersonation_sessions WHERE admin_user_id = $1", [a2.userId]))[0].n)).toBe(0);
    // Their own salon still works.
    expect((await call(h, "GET", "/clients", { token: tok })).status).toBe(200);
  });

  it("an expired admin token: 404 (brief), and never admin data", async () => {
    const c = claimsOf(admin);
    const expired = await forge({ sub: c.sub, sid: c.sid, tid: c.tid ?? null, typ: "access", iat: Math.floor(Date.now() / 1000) - 3600, exp: Math.floor(Date.now() / 1000) - 60 });
    await expectHidden("expired", expired);
  });

  it("a token signed with another secret, or with alg none, gets nothing", async () => {
    const c = claimsOf(admin);
    const wrong = await forge({ sub: c.sub, sid: c.sid, tid: null, typ: "access", exp: Math.floor(Date.now() / 1000) + 600 }, "not-the-secret-0123456789abcdef0123456789");
    const none = `${Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url")}.${Buffer.from(JSON.stringify({ sub: c.sub, sid: c.sid, tid: null, typ: "access", exp: Math.floor(Date.now() / 1000) + 600 })).toString("base64url")}.`;
    for (const t of [wrong, none]) {
      const r = await call(h, "GET", "/admin/tenants", { token: t });
      expect([401, 404]).toContain(r.status);
      expect(r.body?.data).toBeUndefined();
    }
  });

  it("an admin demoted after the token was issued: 404 on every route at once", async () => {
    const a2 = await promotedAdmin();
    const tok = await loginAs(h, a2.email, a2.tenantId);
    await fresh(a2.userId);
    expect((await call(h, "GET", "/admin/tenants", { token: tok })).status).toBe(200);
    await q("UPDATE users SET is_platform_admin = false WHERE id = $1", [a2.userId]);
    await expectHidden("demoted", tok);
  });

  it("an admin whose own account was deleted (users.deleted_at): 404 on every route, though the token is unexpired", async () => {
    const a2 = await promotedAdmin();
    const tok = await loginAs(h, a2.email, a2.tenantId);
    await fresh(a2.userId);
    expect((await call(h, "GET", "/admin/me", { token: tok })).status).toBe(200);
    await q("UPDATE users SET deleted_at = now() WHERE id = $1", [a2.userId]);
    try {
      await expectHidden("deleted admin", tok);
    } finally {
      await q("UPDATE users SET deleted_at = NULL WHERE id = $1", [a2.userId]);
    }
  });

  it("an admin who signed out: the revoked session gets nothing", async () => {
    const a2 = await promotedAdmin();
    const l = await login(h, a2.email, PASSWORD, { tenantId: a2.tenantId });
    await fresh(a2.userId);
    expect((await call(h, "GET", "/admin/me", { token: l.token })).status).toBe(200);
    await call(h, "POST", "/auth/logout", { token: l.token, cookie: l.cookie, body: {} });
    expect([401, 404]).toContain((await call(h, "GET", "/admin/me", { token: l.token })).status);
  });
});

// ------------------------------------------------------------------------------------------------------------------
describe("admin edge cases", () => {
  it("an admin with a salon of their own: the panel and their salon both work; impersonating their own salon's owner (themselves) is 409", async () => {
    const a2 = await promotedAdmin();
    const tok = await loginAs(h, a2.email, a2.tenantId);
    await fresh(a2.userId);
    const me = await call(h, "GET", "/me", { token: tok });
    expect(me.body.user.isPlatformAdmin).toBe(true);
    expect(me.body.tenant.id).toBe(a2.tenantId);
    expect((await call(h, "GET", "/admin/tenants?limit=1", { token: tok })).status).toBe(200);
    expect((await call(h, "GET", "/clients", { token: tok })).status).toBe(200);
    const self = await impersonate(a2.tenantId, { reason: "myself" }, tok);
    expect([self.status, self.body?.error?.code]).toEqual([409, "CANNOT_IMPERSONATE_SELF"]);
    expect(Number((await q("SELECT count(*)::int AS n FROM impersonation_sessions WHERE admin_user_id = $1", [a2.userId]))[0].n)).toBe(0);
  });

  it("an admin with no salon: the panel works, salon routes say NO_TENANT (never another salon's data)", async () => {
    expect((await call(h, "GET", "/admin/me", { token: admin })).status).toBe(200);
    const r = await call(h, "GET", "/clients", { token: admin });
    expect([r.status, r.body.error.code]).toEqual([403, "NO_TENANT"]);
    // Choosing a salon they're no member of is refused.
    const sw = await call(h, "POST", "/me/switch-tenant", { token: admin, body: { tenantId: GLOW } });
    expect([403, 404]).toContain(sw.status);
  });

  it.each([
    ["demoted", "UPDATE users SET is_platform_admin = false WHERE id = $1", "UPDATE users SET is_platform_admin = true WHERE id = $1"],
    ["deleted", "UPDATE users SET deleted_at = now() WHERE id = $1", "UPDATE users SET deleted_at = NULL WHERE id = $1"],
  ])("an admin %s while an impersonation is live: the impersonation token dies at once (review fix)", async (_label, change, undo) => {
    const a2 = await promotedAdmin();
    const tok = await loginAs(h, a2.email, a2.tenantId);
    await fresh(a2.userId);
    const r = await impersonate(home.tenantId, { reason: "demotion check" }, tok);
    expect(r.status).toBe(201);
    const imp = r.body.accessToken as string;
    expect((await call(h, "GET", "/clients", { token: imp })).status).toBe(200);
    await q(change, [a2.userId]);
    try {
      expect((await call(h, "GET", "/clients", { token: imp })).status).toBe(401);
      expect((await call(h, "POST", "/clients", { token: imp, body: { firstName: "Demoted", lastName: "Admin", phone: "+919811100081" } })).status).toBe(401);
    } finally {
      await q(undo, [a2.userId]);
      await call(h, "POST", `/admin/impersonations/${r.body.impersonation.sessionId}/stop`, { token: admin });
    }
  });

  it("Google sign-in of a platform admin (2FA on) asks for the TOTP code: no session without it (review fix)", async () => {
    const auth = h.app.get(AuthService);
    const r = await auth.externalLogin(adminId, { ip: "127.0.0.1" }, "google");
    expect(r.kind).toBe("mfa");
    expect(r).not.toHaveProperty("refreshToken");
    expect(r).not.toHaveProperty("session");
  });
});

// ------------------------------------------------------------------------------------------------------------------
describe("impersonation", () => {
  it("chaining: an impersonation token can't start another one (404, audited with outcome 404); no row is made", async () => {
    // Changed (coordinator b): 403 IMPERSONATION_FORBIDDEN → 404 NOT_FOUND on /admin routes.
    const r = await impersonate(GLOW);
    const tok = r.body.accessToken as string;
    try {
      const before = Number((await q("SELECT count(*)::int AS n FROM impersonation_sessions"))[0].n);
      for (const t of [GLOW, URBAN]) {
        const c = await call(h, "POST", `/admin/tenants/${t}/impersonate`, { token: tok, body: { reason: "chain" } });
        expect([c.status, c.body?.error?.code]).toEqual([404, "NOT_FOUND"]);
      }
      expect(Number((await q("SELECT count(*)::int AS n FROM impersonation_sessions"))[0].n)).toBe(before);
      const rows = await q("SELECT diff FROM audit_logs WHERE action = 'impersonation.request' AND entity_id = $1", [r.body.impersonation.sessionId]);
      expect(rows.filter((x) => x.diff.route === "/api/v1/admin/tenants/:id/impersonate" && x.diff.outcome === 404)).toHaveLength(2);
    } finally {
      await stopImp(tok);
    }
  });

  it("two live impersonations by one admin stay in their own salons", async () => {
    const a = await impersonate(GLOW);
    const b = await impersonate(URBAN);
    expect([a.status, b.status]).toEqual([201, 201]);
    try {
      const urbanClient = (await q("SELECT id FROM clients WHERE tenant_id = $1 LIMIT 1", [URBAN]))[0].id as string;
      const glowClient = (await q("SELECT id FROM clients WHERE tenant_id = $1 LIMIT 1", [GLOW]))[0].id as string;
      expect((await call(h, "GET", `/clients/${urbanClient}`, { token: a.body.accessToken })).status).toBe(404);
      expect((await call(h, "GET", `/clients/${glowClient}`, { token: b.body.accessToken })).status).toBe(404);
      expect((await call(h, "GET", `/clients/${glowClient}`, { token: a.body.accessToken })).status).toBe(200);
    } finally {
      await stopImp(a.body.accessToken);
      await stopImp(b.body.accessToken);
    }
  });

  it("targets: another platform admin (403), a disabled, removed or deleted member, another salon's member, a deleted salon (404); no row for any", async () => {
    const s = await salon();
    const before = Number((await q("SELECT count(*)::int AS n FROM impersonation_sessions WHERE tenant_id = $1", [s.tenantId]))[0].n);
    // The salon's owner is also a platform admin.
    await q("UPDATE users SET is_platform_admin = true WHERE id = $1", [s.userId]);
    const asAdmin = await impersonate(s.tenantId);
    expect([asAdmin.status, asAdmin.body?.error?.code]).toEqual([403, "CANNOT_IMPERSONATE_ADMIN"]);
    await q("UPDATE users SET is_platform_admin = false WHERE id = $1", [s.userId]);

    const disabled = await joinAs(h, s.token, "receptionist");
    const disabledId = (await q("SELECT id FROM users WHERE email = $1", [disabled.email]))[0].id as string;
    await q("UPDATE memberships SET status = 'disabled' WHERE tenant_id = $1 AND user_id = $2", [s.tenantId, disabledId]);
    expect((await impersonate(s.tenantId, { userId: disabledId, reason: "disabled member" })).status).toBe(404);

    const removed = await joinAs(h, s.token, "staff");
    const removedId = (await q("SELECT id FROM users WHERE email = $1", [removed.email]))[0].id as string;
    const removedMembership = (await q("SELECT id FROM memberships WHERE tenant_id = $1 AND user_id = $2", [s.tenantId, removedId]))[0].id as string;
    expect((await call(h, "DELETE", `/members/${removedMembership}`, { token: s.token })).status).toBeLessThan(300);
    expect((await impersonate(s.tenantId, { userId: removedId, reason: "removed member" })).status).toBe(404);

    const deleted = await joinAs(h, s.token, "manager");
    const deletedId = (await q("SELECT id FROM users WHERE email = $1", [deleted.email]))[0].id as string;
    await q("UPDATE users SET deleted_at = now() WHERE id = $1", [deletedId]);
    expect((await impersonate(s.tenantId, { userId: deletedId, reason: "deleted user" })).status).toBe(404);

    expect((await impersonate(s.tenantId, { userId: glowOwnerId, reason: "other salon's owner" })).status).toBe(404);
    expect((await impersonate(s.tenantId, { userId: NIL, reason: "nobody" })).status).toBe(404);
    expect((await impersonate(s.tenantId, { userId: "not-a-uuid", reason: "bad id" })).status).toBe(400);

    expect(Number((await q("SELECT count(*)::int AS n FROM impersonation_sessions WHERE tenant_id = $1", [s.tenantId]))[0].n)).toBe(before);

    await q("UPDATE tenants SET deleted_at = now() WHERE id = $1", [s.tenantId]);
    expect((await impersonate(s.tenantId)).status).toBe(404);
    expect(Number((await q("SELECT count(*)::int AS n FROM impersonation_sessions WHERE tenant_id = $1", [s.tenantId]))[0].n)).toBe(before);
  });

  it("reason: trimmed, 3..500", async () => {
    expect((await impersonate(GLOW, { reason: "  ab  " })).status).toBe(400);
    expect((await impersonate(GLOW, { reason: "x".repeat(501) })).status).toBe(400);
    expect((await impersonate(GLOW, {})).status).toBe(400);
    const ok = await impersonate(GLOW, { reason: "y".repeat(500) });
    expect(ok.status).toBe(201);
    await stopImp(ok.body.accessToken);
  });

  it("a cancelled salon fails half-way: 409, and the row made for it is ended and audited both ways (nothing left live)", async () => {
    const s = await salon();
    await q("UPDATE tenants SET status = 'cancelled' WHERE id = $1", [s.tenantId]);
    const r = await impersonate(s.tenantId);
    expect([r.status, r.body?.error?.code]).toEqual([409, "TENANT_UNAVAILABLE"]);
    const rows = await q("SELECT id, ended_at FROM impersonation_sessions WHERE tenant_id = $1", [s.tenantId]);
    expect(rows).toHaveLength(1);
    expect(rows[0].ended_at).not.toBeNull();
    expect(await h.redis.exists(`imp:live:${rows[0].id}`)).toBe(0);
    const acts = (await q("SELECT action FROM audit_logs WHERE tenant_id = $1 AND action LIKE 'admin.impersonation.%' ORDER BY created_at", [s.tenantId])).map((x) => x.action);
    expect(acts).toEqual(["admin.impersonation.started", "admin.impersonation.stopped"]);
  });

  it("expiry: the row, the token and the Redis key all last exactly 15 minutes; a token past its exp is refused even while the key lives", async () => {
    const r = await impersonate(GLOW);
    const tok = r.body.accessToken as string;
    const sid = r.body.impersonation.sessionId as string;
    try {
      const [row] = await q("SELECT started_at, expires_at FROM impersonation_sessions WHERE id = $1", [sid]);
      expect(new Date(row.expires_at).getTime() - new Date(row.started_at).getTime()).toBe(15 * 60_000);
      const c = claimsOf(tok);
      expect(Number(c.exp) - Number(c.iat)).toBeGreaterThanOrEqual(14 * 60 + 58);
      expect(Number(c.exp) - Number(c.iat)).toBeLessThanOrEqual(15 * 60);
      expect(Number(c.exp) * 1000).toBeLessThanOrEqual(new Date(row.expires_at).getTime() + 1000);
      const ttl = await h.redis.ttl(`imp:live:${sid}`);
      expect(ttl).toBeGreaterThan(14 * 60);
      expect(ttl).toBeLessThanOrEqual(15 * 60);
      // Time travel: the same claims, 15 minutes and a second later (exp passed), Redis key still there.
      const late = await forge({ ...c, iat: Number(c.iat) - 15 * 60 - 1, exp: Math.floor(Date.now() / 1000) - 1 });
      expect((await call(h, "GET", "/clients", { token: late })).status).toBe(401);
      // A forged longer token for the same session (if the secret leaked) is still bounded by the Redis key.
      await h.redis.pexpire(`imp:live:${sid}`, 1);
      await new Promise((res) => setTimeout(res, 20));
      const longer = await forge({ ...c, exp: Math.floor(Date.now() / 1000) + 3600 });
      expect((await call(h, "GET", "/clients", { token: longer })).status).toBe(401);
      expect((await call(h, "GET", "/clients", { token: tok })).status).toBe(401);
      expect((await call(h, "GET", "/impersonation", { token: tok })).status).toBe(401);
    } finally {
      await call(h, "POST", `/admin/impersonations/${sid}/stop`, { token: admin });
    }
  });

  it("the imp claim must match the live key's admin: a token naming another admin for the same session is refused", async () => {
    const r = await impersonate(GLOW);
    const tok = r.body.accessToken as string;
    try {
      const c = claimsOf(tok);
      const spoof = await forge({ ...c, imp: glowOwnerId });
      expect((await call(h, "GET", "/clients", { token: spoof })).status).toBe(401);
    } finally {
      await stopImp(tok);
    }
  });

  it("after stop: 401 at once on reads, writes, public routes with auth, and the banner", async () => {
    const r = await impersonate(GLOW);
    const tok = r.body.accessToken as string;
    expect((await call(h, "POST", "/impersonation/stop", { token: tok })).status).toBe(204);
    const before = Number((await q("SELECT count(*)::int AS n FROM clients WHERE tenant_id = $1", [GLOW]))[0].n);
    for (const [m, p, body] of [
      ["GET", "/clients"],
      ["GET", "/me"],
      ["GET", "/impersonation"],
      ["POST", "/clients", { firstName: "After", lastName: "Stop", phone: "+919811100099" }],
      ["PATCH", "/business", { name: "After stop" }],
      ["POST", "/impersonation/stop"],
    ] as Array<["GET" | "POST" | "PATCH", string, unknown?]>) {
      expect([m, p, (await call(h, m, p, { token: tok, body })).status]).toEqual([m, p, 401]);
    }
    expect(Number((await q("SELECT count(*)::int AS n FROM clients WHERE tenant_id = $1", [GLOW]))[0].n)).toBe(before);
  });

  it("while live, every refused route answers 403 IMPERSONATION_FORBIDDEN (/admin: 404) and leaves an impersonation.request row with that outcome", async () => {
    // Changed (coordinator b): the /admin entries now expect 404 NOT_FOUND (audited as 404); the rest stay 403.
    const r = await impersonate(GLOW);
    const tok = r.body.accessToken as string;
    const sid = r.body.impersonation.sessionId as string;
    const ann = await call(h, "POST", "/admin/announcements", { token: admin, body: { title: `Imp ${tag()}`, body: "x", startsAt: new Date(Date.now() - 60_000).toISOString() } });
    const refused: Array<["GET" | "POST" | "PATCH" | "PUT" | "DELETE", string, unknown?]> = [
      // /auth/*
      ["POST", "/auth/login", { email: DEMO.users.glowOwner, password: PASSWORD }],
      ["POST", "/auth/logout", {}],
      ["POST", "/auth/refresh", {}],
      ["GET", "/auth/sessions"],
      ["POST", "/auth/2fa/setup"],
      ["POST", "/auth/forgot", { email: DEMO.users.glowOwner }],
      ["DELETE", "/auth/sessions"],
      // /admin*
      ["GET", "/admin/me"],
      ["GET", "/admin/tenants"],
      ["GET", `/admin/tenants/${GLOW}`],
      ["PATCH", `/admin/tenants/${GLOW}/flags`, { flags: { early_access: true } }],
      ["POST", `/admin/impersonations/${sid}/stop`],
      ["POST", "/admin/announcements", { title: "x", body: "y", startsAt: new Date().toISOString() }],
      // profile, salons, invitations, devices, dismissals
      ["PATCH", "/me", { name: "Renamed by support" }],
      ["PATCH", "/me", { locale: "fr" }],
      ["POST", "/me/switch-tenant", { tenantId: URBAN }],
      ["POST", "/tenants", { businessName: "Support's salon" }],
      ["POST", "/invitations/some-invitation-token/accept", { name: "x", password: PASSWORD }],
      ["POST", "/push/subscribe", { endpoint: "https://push.example/qa16", keys: { p256dh: "x", auth: "y" } }],
      ["DELETE", "/push/subscribe", { endpoint: "https://push.example/qa16" }],
      ["POST", `/announcements/${ann.body.id}/dismiss`],
    ];
    try {
      const isAdmin = (p: string) => p.startsWith("/admin");
      for (const [m, p, body] of refused) {
        const res = await call(h, m, p, { token: tok, body });
        const want = isAdmin(p) ? [404, "NOT_FOUND"] : [403, "IMPERSONATION_FORBIDDEN"];
        expect([m, p, res.status, res.body?.error?.code]).toEqual([m, p, ...want]);
      }
      const rows = await q("SELECT user_id, impersonator_id, tenant_id, diff FROM audit_logs WHERE action = 'impersonation.request' AND entity_id = $1", [sid]);
      const refusedRows = rows.filter((x) => x.diff.outcome === 403 || x.diff.outcome === 404);
      expect(refusedRows.filter((x) => x.diff.outcome === 404)).toHaveLength(refused.filter(([, p]) => isAdmin(p)).length);
      expect(refusedRows.filter((x) => x.diff.outcome === 403)).toHaveLength(refused.filter(([, p]) => !isAdmin(p)).length);
      for (const x of refusedRows) expect([x.user_id, x.impersonator_id, x.tenant_id]).toEqual([glowOwnerId, adminId, GLOW]);
      // The member's profile is untouched; the dismissal wasn't made.
      expect((await q("SELECT name, locale FROM users WHERE id = $1", [glowOwnerId]))[0]).toEqual({ name: "Meera Kapoor", locale: "en" });
      expect(Number((await q("SELECT count(*)::int AS n FROM announcement_dismissals WHERE announcement_id = $1", [ann.body.id]))[0].n)).toBe(0);
      expect(Number((await q("SELECT count(*)::int AS n FROM push_subscriptions WHERE endpoint = 'https://push.example/qa16'"))[0].n)).toBe(0);
    } finally {
      await stopImp(tok);
      await call(h, "DELETE", `/admin/announcements/${ann.body.id}`, { token: admin });
    }
  });

  it("while live, the @NoImpersonation routes (team, payments, WhatsApp, calendars, domains, Meta leads, channels, phone numbers, export) are 403 and audited", async () => {
    // Changed (review fixes): Dev B added @NoImpersonation to these; the list now covers every decorated route.
    // No API-key route and no delete-the-salon route exist in this build (checked: no controller).
    const r = await impersonate(home.tenantId);
    const tok = r.body.accessToken as string;
    const sid = r.body.impersonation.sessionId as string;
    // The guard refuses before the id is looked up, so any staff id will do (QA's salon has no staff row yet).
    const staffRow = ((await q("SELECT id FROM staff WHERE tenant_id = $1 LIMIT 1", [home.tenantId]))[0]?.id as string | undefined) ?? NIL;
    const staffMembership = (await q("SELECT id FROM memberships WHERE tenant_id = $1 AND role = 'staff' LIMIT 1", [home.tenantId]))[0].id as string;
    const membersBefore = (await q("SELECT id, role, status FROM memberships WHERE tenant_id = $1 ORDER BY id", [home.tenantId]));
    const sensitive: Array<["POST" | "PUT" | "PATCH" | "DELETE", string, unknown?]> = [
      ["POST", "/clients/export", {}],
      ["PUT", "/domain", { host: "qa16.example.com" }],
      ["POST", "/domain/verify", {}],
      ["DELETE", "/domain"],
      ["PUT", "/payments/connection", {}],
      ["DELETE", "/payments/connection"],
      ["POST", `/staff/${staffRow}/gcal/connect`, {}],
      ["DELETE", `/staff/${staffRow}/gcal`],
      ["POST", `/staff/${staffRow}/ics`, {}],
      ["DELETE", `/staff/${staffRow}/ics`],
      ["POST", "/integrations/meta-leads", {}],
      ["DELETE", "/integrations/meta-leads"],
      ["PATCH", `/members/${staffMembership}`, { role: "manager" }],
      ["DELETE", `/members/${staffMembership}`],
      ["POST", "/invitations", { email: "qa16.invite@example.test", role: "owner" }],
      ["DELETE", `/invitations/${NIL}`],
      ["PATCH", `/phone-numbers/${NIL}`, {}],
      ["POST", "/whatsapp/embedded-signup", {}],
      ["DELETE", "/whatsapp/account"],
      ["POST", "/whatsapp/account/check", {}],
      ["POST", "/whatsapp/account/app-sync", {}],
      ["PUT", "/whatsapp/catalog", {}],
      ["DELETE", "/whatsapp/catalog"],
      ["POST", "/whatsapp/catalog/sync", {}],
      ["POST", "/me/whatsapp-alerts/code", {}],
      ["PATCH", "/me/whatsapp-alerts", {}],
      ["DELETE", "/me/whatsapp-alerts"],
      ["PUT", "/channels/telegram", {}],
      ["DELETE", "/channels/telegram"],
      ["POST", "/channels/sms/test", {}],
      // Phase 18E: WhatsApp through the salon's Twilio account.
      ["PUT", "/whatsapp/twilio", {}],
      ["DELETE", "/whatsapp/twilio"],
      ["PUT", "/whatsapp/twilio/content", {}],
      ["POST", "/whatsapp/twilio/test", {}],
    ];
    try {
      const got: Array<[string, string, number, string | undefined]> = [];
      for (const [m, p, body] of sensitive) {
        const res = await call(h, m, p, { token: tok, body });
        got.push([m, p, res.status, res.body?.error?.code]);
      }
      expect(got.filter(([, , st, c]) => st !== 403 || c !== "IMPERSONATION_FORBIDDEN")).toEqual([]);
      const rows = await q("SELECT diff FROM audit_logs WHERE action = 'impersonation.request' AND entity_id = $1 AND (diff->>'outcome') = '403'", [sid]);
      expect(rows).toHaveLength(sensitive.length);
      expect(await q("SELECT id, role, status FROM memberships WHERE tenant_id = $1 ORDER BY id", [home.tenantId])).toEqual(membersBefore);
      expect(Number((await q("SELECT count(*)::int AS n FROM invitations WHERE email = 'qa16.invite@example.test'"))[0].n)).toBe(0);
      // The salon's own reads of those settings still work for the member (only changes are refused).
      expect((await call(h, "GET", "/members", { token: tok })).status).toBe(200);
    } finally {
      await stopImp(tok);
    }
  });

  it("writes are audited with both people, a failed write too; the salon's Activity feed names platform support", async () => {
    const r = await impersonate(GLOW);
    const tok = r.body.accessToken as string;
    const sid = r.body.impersonation.sessionId as string;
    try {
      const created = await call(h, "POST", "/clients", { token: tok, body: { firstName: "Supportmade", lastName: tag(), phone: "+919811100071" } });
      expect(created.status).toBe(201);
      const row = (await q("SELECT user_id, impersonator_id FROM audit_logs WHERE tenant_id = $1 AND entity = 'client' AND entity_id = $2", [GLOW, created.body.id]))[0];
      expect(row).toEqual({ user_id: glowOwnerId, impersonator_id: adminId });
      // A write refused by validation still leaves its impersonation.request row (outcome 400).
      const bad = await call(h, "POST", "/clients", { token: tok, body: { firstName: "" } });
      expect(bad.status).toBe(400);
      const outcomes = (await q("SELECT diff FROM audit_logs WHERE action = 'impersonation.request' AND entity_id = $1 AND diff->>'route' = '/api/v1/clients'", [sid])).map((x) => x.diff.outcome);
      expect(outcomes.sort()).toEqual([400, "ok"].sort());
      // The real owner's Activity feed: done by "Platform support (as Meera Kapoor)".
      const feed = await call(h, "GET", "/activity?limit=50", { token: glowOwner });
      const item = feed.body.data.find((x: { entityId: string }) => x.entityId === created.body.id);
      expect(item.who).toEqual({ id: glowOwnerId, name: supportLabel("Meera Kapoor"), support: true });
      // The admin's id/email is not exposed to the salon.
      expect(JSON.stringify(item)).not.toContain(adminId);
      expect(JSON.stringify(feed.body)).not.toContain(DEMO.platformAdmin);
    } finally {
      await stopImp(tok);
    }
  });

  it("a write refused by the member's own permissions (403 FORBIDDEN) leaves an impersonation.request row (review fix)", async () => {
    // Was a probe (it failed: no row); Dev B now audits guard refusals. The member is in QA's own salon (clean-up d).
    const recep = await joinAs(h, home.token, "receptionist");
    const recepId = (await q("SELECT id FROM users WHERE email = $1", [recep.email]))[0].id as string;
    const r = await impersonate(home.tenantId, { userId: recepId, reason: "front desk view" });
    const tok = r.body.accessToken as string;
    const sid = r.body.impersonation.sessionId as string;
    try {
      const res = await call(h, "PATCH", "/business", { token: tok, body: { name: "Not allowed" } });
      expect(res.status).toBe(403);
      // Decision: "every impersonated write … whether it worked or was refused, gets its own impersonation.request row".
      const rows = await q("SELECT diff FROM audit_logs WHERE action = 'impersonation.request' AND entity_id = $1 AND diff->>'route' = '/api/v1/business'", [sid]);
      expect(rows.map((x) => x.diff.outcome)).toEqual([403]);
      // A refused read isn't a write: no row.
      await call(h, "GET", "/reports/dashboard", { token: tok });
      expect((await q("SELECT count(*)::int AS n FROM audit_logs WHERE action = 'impersonation.request' AND entity_id = $1 AND diff->>'method' = 'GET'", [sid]))[0].n).toBe(0);
    } finally {
      await stopImp(tok);
    }
  });

  it("a write refused because the salon is suspended (402) leaves an impersonation.request row with outcome 402 (review fix)", async () => {
    const s = await salon();
    const r = await impersonate(s.tenantId, { reason: "suspended salon check" });
    const tok = r.body.accessToken as string;
    const sid = r.body.impersonation.sessionId as string;
    try {
      await q("UPDATE tenants SET status = 'suspended' WHERE id = $1", [s.tenantId]);
      for (const k of await h.redis.keys(`mc:${s.tenantId}:*`)) await h.redis.del(k);
      const res = await call(h, "POST", "/clients", { token: tok, body: { firstName: "Suspended", lastName: "Write", phone: "+919811100082" } });
      expect([res.status, res.body?.error?.code]).toEqual([402, "TENANT_SUSPENDED"]);
      const rows = await q("SELECT user_id, impersonator_id, diff FROM audit_logs WHERE action = 'impersonation.request' AND entity_id = $1", [sid]);
      expect(rows.map((x) => [x.user_id, x.impersonator_id, x.diff.method, x.diff.route, x.diff.outcome])).toEqual([[s.userId, adminId, "POST", "/api/v1/clients", 402]]);
    } finally {
      await call(h, "POST", `/admin/impersonations/${sid}/stop`, { token: admin });
    }
  });

  it("Redis down: an impersonation token fails closed (never 2xx, nothing written)", async () => {
    const r = await impersonate(GLOW);
    const tok = r.body.accessToken as string;
    const h2 = await openHarness({ DATABASE_PLATFORM_URL: process.env.TEST_PLATFORM_URL! });
    try {
      const r2 = h2.app.get<symbol, Redis>(REDIS);
      // (a) only reads of the live key fail
      const realGet = r2.get.bind(r2);
      (r2 as unknown as { get: unknown }).get = (k: string) => (String(k).startsWith("imp:live:") ? Promise.reject(new Error("ECONNREFUSED (simulated)")) : realGet(k));
      const a = await call(h2, "GET", "/clients", { token: tok });
      expect(a.status).toBeGreaterThanOrEqual(400);
      // (b) the whole connection is gone
      r2.disconnect();
      const before = Number((await q("SELECT count(*)::int AS n FROM clients WHERE tenant_id = $1 AND first_name = 'RedisDown'", [GLOW]))[0].n);
      const b = await call(h2, "GET", "/clients", { token: tok });
      expect(b.status).toBeGreaterThanOrEqual(400);
      const w = await call(h2, "POST", "/clients", { token: tok, body: { firstName: "RedisDown", lastName: "X", phone: "+919811100072" } });
      expect(w.status).toBeGreaterThanOrEqual(400);
      expect(Number((await q("SELECT count(*)::int AS n FROM clients WHERE tenant_id = $1 AND first_name = 'RedisDown'", [GLOW]))[0].n)).toBe(before);
    } finally {
      await h2.close().catch(() => undefined);
    }
    // (c) Redis restarted empty (the key is lost): 401.
    await h.redis.del(`imp:live:${r.body.impersonation.sessionId}`);
    expect((await call(h, "GET", "/clients", { token: tok })).status).toBe(401);
    await call(h, "POST", `/admin/impersonations/${r.body.impersonation.sessionId}/stop`, { token: admin });
  });

  it("rate limit on starts: 20 an hour per admin, refused starts count, the 21st is 429 and makes nothing; another admin is unaffected", async () => {
    const s = await salon();
    await fresh();
    // 1 refused (bad member) + 19 good = 20 consumed.
    expect((await impersonate(s.tenantId, { userId: NIL, reason: "counts too" })).status).toBe(404);
    for (let i = 0; i < 19; i++) {
      await h.redis.del(`bf:admin:${adminId}`);
      const r = await impersonate(s.tenantId, { reason: `rate ${i}` });
      expect(r.status).toBe(201);
      await stopImp(r.body.accessToken);
    }
    const rows = Number((await q("SELECT count(*)::int AS n FROM impersonation_sessions WHERE tenant_id = $1", [s.tenantId]))[0].n);
    const audits = Number((await q("SELECT count(*)::int AS n FROM audit_logs WHERE tenant_id = $1 AND action = 'admin.impersonation.started'", [s.tenantId]))[0].n);
    const limited = await impersonate(s.tenantId, { reason: "one too many" });
    expect([limited.status, limited.body?.error?.code]).toEqual([429, "RATE_LIMITED"]);
    expect(Number(limited.headers["retry-after"])).toBeGreaterThan(0);
    expect(Number((await q("SELECT count(*)::int AS n FROM impersonation_sessions WHERE tenant_id = $1", [s.tenantId]))[0].n)).toBe(rows);
    expect(Number((await q("SELECT count(*)::int AS n FROM audit_logs WHERE tenant_id = $1 AND action = 'admin.impersonation.started'", [s.tenantId]))[0].n)).toBe(audits);
    // Other admin routes still work for this admin (separate bucket).
    expect((await call(h, "GET", "/admin/me", { token: admin })).status).toBe(200);
    const a2 = await promotedAdmin();
    const tok2 = await loginAs(h, a2.email, a2.tenantId);
    const other = await impersonate(s.tenantId, { reason: "second admin" }, tok2);
    expect(other.status).toBe(201);
    await stopImp(other.body.accessToken);
    await fresh();
  });

  it("another admin can stop a colleague's session from the panel; the stop is audited to the one who stopped it", async () => {
    const a2 = await promotedAdmin();
    const tok2 = await loginAs(h, a2.email, a2.tenantId);
    const r = await impersonate(GLOW);
    const sid = r.body.impersonation.sessionId as string;
    const s = await call(h, "POST", `/admin/impersonations/${sid}/stop`, { token: tok2 });
    expect(s.status).toBe(200);
    expect((await call(h, "GET", "/clients", { token: r.body.accessToken })).status).toBe(401);
    const row = (await q("SELECT user_id FROM audit_logs WHERE action = 'admin.impersonation.stopped' AND diff->>'sessionId' = $1", [sid]))[0];
    expect(row.user_id).toBe(a2.userId);
    expect((await call(h, "POST", "/admin/impersonations/not-a-uuid/stop", { token: admin })).status).toBe(400);
    expect((await call(h, "POST", `/admin/impersonations/${NIL}/stop`, { token: admin })).status).toBe(404);
  });
});

// ------------------------------------------------------------------------------------------------------------------
describe("audit of admin reads and changes", () => {
  it("every admin read writes one admin.viewed row (route, params, query; no salon id)", async () => {
    const reads = ["/admin/me", "/admin/tenants?q=glow", `/admin/tenants/${GLOW}`, "/admin/flags", "/admin/plans", `/admin/tenants/${GLOW}/billing`, "/admin/impersonations", "/admin/metrics?month=2020-01", "/admin/usage?month=2020-01", "/admin/announcements", "/admin/audit?limit=1"];
    for (const p of reads) {
      const seen = (await q("SELECT id FROM audit_logs WHERE action = 'admin.viewed' AND user_id = $1", [adminId])).map((x) => x.id);
      const r = await call(h, "GET", p, { token: admin });
      expect([p, r.status, r.status === 200 ? null : r.body]).toEqual([p, 200, null]);
      const rows = await q("SELECT tenant_id, user_id, entity, entity_id, diff FROM audit_logs WHERE action = 'admin.viewed' AND user_id = $1 AND NOT (id = ANY($2::uuid[]))", [adminId, seen]);
      expect([p, rows.length]).toEqual([p, 1]);
      expect(rows[0].tenant_id).toBeNull();
      expect(rows[0].diff.route).toMatch(/^\/api\/v1\/admin/);
      if (p.includes("?")) expect(Object.keys(rows[0].diff.query).length).toBeGreaterThan(0);
    }
  });

  it("billing changes from the panel are audited on the salon with from/to, by the admin", async () => {
    const s = await salon();
    const sus = await call(h, "PATCH", `/admin/tenants/${s.tenantId}/status`, { token: admin, body: { status: "suspended", reason: "QA abuse check" } });
    expect(sus.status).toBe(200);
    const back = await call(h, "PATCH", `/admin/tenants/${s.tenantId}/status`, { token: admin, body: { status: "active" } });
    expect(back.status).toBe(200);
    const trial = await call(h, "PATCH", `/admin/tenants/${s.tenantId}/trial`, { token: admin, body: { days: 3 } });
    expect(trial.status).toBe(200);
    const rows = await q("SELECT action, user_id, impersonator_id, diff FROM audit_logs WHERE tenant_id = $1 AND action LIKE 'admin.billing.%' ORDER BY created_at", [s.tenantId]);
    expect(rows.map((x) => x.action)).toEqual(["admin.billing.status_changed", "admin.billing.status_changed", "admin.billing.trial_extended"]);
    for (const x of rows) expect([x.user_id, x.impersonator_id]).toEqual([adminId, null]);
    expect(rows[0].diff.status).toEqual({ from: "trial", to: "suspended" });
    expect(rows[2].diff.trialEndsAt).toEqual({ from: expect.any(String), to: expect.any(String) });
    // Validation failures change nothing and write nothing.
    const n = rows.length;
    expect((await call(h, "PATCH", `/admin/tenants/${s.tenantId}/trial`, { token: admin, body: { days: 0 } })).status).toBe(400);
    expect((await call(h, "PATCH", `/admin/tenants/${s.tenantId}/status`, { token: admin, body: { status: "cancelled" } })).status).toBe(400);
    expect((await q("SELECT count(*)::int AS n FROM audit_logs WHERE tenant_id = $1 AND action LIKE 'admin.billing.%'", [s.tenantId]))[0].n).toBe(n);
  });

  /** A trigger that makes the audit insert fail for one action: the change it belongs to must roll back with it. */
  async function failAuditFor(action: string, fn: () => Promise<void>) {
    const name = `qa16_fail_${action.replace(/\W/g, "_")}`;
    await q(`CREATE OR REPLACE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.action = '${action}' THEN RAISE EXCEPTION 'qa16 audit failure'; END IF; RETURN NEW; END $$`);
    await q(`CREATE TRIGGER ${name} BEFORE INSERT ON audit_logs FOR EACH ROW EXECUTE FUNCTION ${name}()`);
    try {
      await fn();
    } finally {
      await q(`DROP TRIGGER IF EXISTS ${name} ON audit_logs`);
      await q(`DROP FUNCTION IF EXISTS ${name}()`);
    }
  }

  it("atomic: a flag change whose audit row fails is not applied", async () => {
    const s = await salon();
    await failAuditFor("admin.tenant.flags_changed", async () => {
      const r = await call(h, "PATCH", `/admin/tenants/${s.tenantId}/flags`, { token: admin, body: { flags: { early_access: true } } });
      expect(r.status).toBeGreaterThanOrEqual(500);
    });
    expect((await q("SELECT feature_flags FROM tenants WHERE id = $1", [s.tenantId]))[0].feature_flags).toEqual({});
  });

  it("atomic: an announcement whose audit row fails is not created, changed or deleted", async () => {
    const t = tag();
    await failAuditFor("admin.announcement.created", async () => {
      const r = await call(h, "POST", "/admin/announcements", { token: admin, body: { title: t, body: "x", startsAt: new Date().toISOString() } });
      expect(r.status).toBeGreaterThanOrEqual(500);
    });
    expect(Number((await q("SELECT count(*)::int AS n FROM announcements WHERE title = $1", [t]))[0].n)).toBe(0);
    const a = await call(h, "POST", "/admin/announcements", { token: admin, body: { title: t, body: "one", startsAt: new Date().toISOString() } });
    await failAuditFor("admin.announcement.updated", async () => {
      expect((await call(h, "PATCH", `/admin/announcements/${a.body.id}`, { token: admin, body: { body: "two" } })).status).toBeGreaterThanOrEqual(500);
    });
    await failAuditFor("admin.announcement.deleted", async () => {
      expect((await call(h, "DELETE", `/admin/announcements/${a.body.id}`, { token: admin })).status).toBeGreaterThanOrEqual(500);
    });
    expect((await q("SELECT body FROM announcements WHERE id = $1", [a.body.id]))[0]).toEqual({ body: "one" });
    await call(h, "DELETE", `/admin/announcements/${a.body.id}`, { token: admin });
  });

  it("atomic: an impersonation whose start audit fails leaves no session row, no live key and no usable token", async () => {
    const s = await salon();
    const liveBefore = (await h.redis.keys("imp:live:*")).length;
    await failAuditFor("admin.impersonation.started", async () => {
      const r = await impersonate(s.tenantId);
      expect(r.status).toBeGreaterThanOrEqual(500);
      expect(r.body?.accessToken).toBeUndefined();
    });
    expect(Number((await q("SELECT count(*)::int AS n FROM impersonation_sessions WHERE tenant_id = $1", [s.tenantId]))[0].n)).toBe(0);
    expect((await h.redis.keys("imp:live:*")).length).toBe(liveBefore);
  });

  it("atomic: a stop whose audit fails leaves the session live (not half-ended)", async () => {
    const r = await impersonate(GLOW);
    const sid = r.body.impersonation.sessionId as string;
    await failAuditFor("admin.impersonation.stopped", async () => {
      expect((await call(h, "POST", `/admin/impersonations/${sid}/stop`, { token: admin })).status).toBeGreaterThanOrEqual(500);
    });
    const row = (await q("SELECT ended_at FROM impersonation_sessions WHERE id = $1", [sid]))[0];
    // Either nothing happened (still live, token works), or (acceptable) the whole stop happened; never a mix.
    const works = (await call(h, "GET", "/clients", { token: r.body.accessToken })).status === 200;
    expect({ ended: row.ended_at !== null, tokenWorks: works }).toEqual({ ended: false, tokenWorks: true });
    await call(h, "POST", `/admin/impersonations/${sid}/stop`, { token: admin });
  });

  it("app_user (the salon) never sees the platform's tenant-less admin rows about it", async () => {
    await call(h, "GET", `/admin/tenants/${GLOW}`, { token: admin });
    const feed = await call(h, "GET", "/activity?limit=100", { token: glowOwner });
    expect(JSON.stringify(feed.body)).not.toMatch(/admin\.viewed|impersonation\.request/);
  });
});

// ------------------------------------------------------------------------------------------------------------------
describe("search and paging", () => {
  let special: Salon;
  let lookalike: Salon;
  let uni: Salon;
  let phoned: Salon;
  const T = tag();
  const ids = (r: { body: { data: Array<{ id: string }> } }) => r.body.data.map((x) => x.id);
  const search = async (qs: string) => {
    await h.redis.del(`bf:admin:${adminId}`);
    return call(h, "GET", `/admin/tenants?${qs}`, { token: admin });
  };
  beforeAll(async () => {
    special = await salon({ businessName: `100% Pure_Salon \\ ${T}` });
    lookalike = await salon({ businessName: `100X PureXSalon ${T}` });
    uni = await salon({ businessName: `Café Ñandú 美容院 💇 ${T}` });
    phoned = await salon({ businessName: `Phone ${T}` });
    await q("UPDATE users SET phone = '+1 (416) 555-0199' WHERE id = $1", [phoned.userId]);
  });

  it("% _ and \\ are literal", async () => {
    const pct = await search(`q=${encodeURIComponent("%")}`);
    expect(pct.status).toBe(200);
    expect(ids(pct)).toContain(special.tenantId);
    expect(ids(pct)).not.toContain(lookalike.tenantId);
    for (const t of pct.body.data) expect(`${t.name}${t.slug}${t.owner?.email}`).toContain("%");
    const us = await search(`q=${encodeURIComponent(`Pure_Salon \\ ${T}`)}`);
    expect(ids(us)).toEqual([special.tenantId]);
    const und = await search(`q=${encodeURIComponent("_")}`);
    for (const t of und.body.data) expect(`${t.name}${t.slug}${t.owner?.email}`).toContain("_");
    const bs = await search(`q=${encodeURIComponent("\\")}`);
    expect(ids(bs)).toEqual([special.tenantId]);
    expect(ids(await search(`q=${encodeURIComponent(`100_ Pure`)}`))).toEqual([]);
  });

  it("SQL-ish input is just text", async () => {
    for (const s of ["'; DROP TABLE tenants; --", "' OR '1'='1", "\") OR true --", "$1", "::uuid", "%' OR 1=1 --"]) {
      const r = await search(`q=${encodeURIComponent(s)}`);
      expect([s, r.status, r.body.data]).toEqual([s, 200, []]);
    }
    expect(Number((await q("SELECT count(*)::int AS n FROM tenants"))[0].n)).toBeGreaterThan(0);
  });

  it("unicode names and emoji are found", async () => {
    for (const s of ["美容院", "💇", "Café Ñandú", "café"]) {
      expect([s, ids(await search(`q=${encodeURIComponent(s)}`))]).toEqual([s, [uni.tenantId]]);
    }
  });

  it("probe: unicode case folding (ÑANDÚ finds Ñandú; depends on the database's ctype)", async () => {
    const [{ ctype }] = await q("SELECT datctype AS ctype FROM pg_database WHERE datname = current_database()");
    const r = await search(`q=${encodeURIComponent("ÑANDÚ")}`);
    expect({ ctype, found: ids(r) }).toEqual({ ctype, found: [uni.tenantId] });
  });

  it("phone formats all find the owner by digits; 3 digits isn't a phone search; a manager's phone doesn't find the salon", async () => {
    for (const s of ["4165550199", "+1 416-555-0199", "(416) 555 0199", "555.0199", "+14165550199", "0199"]) {
      expect([s, ids(await search(`q=${encodeURIComponent(s)}`)).includes(phoned.tenantId)]).toEqual([s, true]);
    }
    expect(ids(await search("q=199"))).not.toContain(phoned.tenantId);
    const m = await joinAs(h, phoned.token, "manager");
    await q("UPDATE users SET phone = '+1 647 555 7788' WHERE email = $1", [m.email]);
    expect(ids(await search(`q=${encodeURIComponent("6475557788")}`))).not.toContain(phoned.tenantId);
  });

  it("q: trimmed, at most 100; whitespace only means no filter", async () => {
    expect((await search(`q=${"a".repeat(100)}`)).status).toBe(200);
    expect((await search(`q=${"a".repeat(101)}`)).status).toBe(400);
    const blank = await search(`q=${encodeURIComponent("   ")}&limit=1`);
    expect(blank.status).toBe(200);
    expect(blank.body.data).toHaveLength(1);
  });

  it("paging edges: limit bounds, cursors far in the past/future, forged cursors", async () => {
    for (const l of ["0", "101", "-1", "abc", "1.5"]) expect([l, (await search(`limit=${l}`)).status]).toEqual([l, 400]);
    expect((await search("limit=100")).status).toBe(200);
    const cur = (iso: string, id = NIL) => Buffer.from(`${iso}|${id}`).toString("base64url");
    const past = await search(`cursor=${cur("1970-01-01T00:00:00.000Z")}`);
    expect([past.status, past.body.data, past.body.next]).toEqual([200, [], null]);
    const future = await search(`cursor=${cur("2999-01-01T00:00:00.000Z")}&limit=3`);
    const first = await search("limit=3");
    expect(ids(future)).toEqual(ids(first));
    for (const bad of [cur("not a date"), cur("2020-01-01T00:00:00.000Z", "x'; --"), Buffer.from("garbage").toString("base64url"), "%%%", "x".repeat(201)]) {
      expect([bad.slice(0, 20), (await search(`cursor=${encodeURIComponent(bad)}`)).status]).toEqual([bad.slice(0, 20), 400]);
    }
    // Unknown parameters (offset) are ignored, not an error, and don't skip rows.
    expect(ids(await search("limit=3&offset=100000"))).toEqual(ids(first));
  });

  it("audit search: limit bounds, wildcard actions refused, an empty far page", async () => {
    await h.redis.del(`bf:admin:${adminId}`);
    expect((await call(h, "GET", "/admin/audit?limit=201", { token: admin })).status).toBe(400);
    expect((await call(h, "GET", `/admin/audit?action=${encodeURIComponent("admin.%")}`, { token: admin })).status).toBe(400);
    expect((await call(h, "GET", `/admin/audit?action=${encodeURIComponent("admin._iewed")}`, { token: admin })).status).toBe(200);
    expect((await call(h, "GET", `/admin/audit?action=${encodeURIComponent("admin._iewed")}`, { token: admin })).body.data).toEqual([]);
    const old = Buffer.from(`1970-01-01T00:00:00.000Z|${NIL}`).toString("base64url");
    const r = await call(h, "GET", `/admin/audit?cursor=${old}`, { token: admin });
    expect([r.status, r.body.data, r.body.next]).toEqual([200, [], null]);
    expect((await call(h, "GET", "/admin/audit?from=yesterday", { token: admin })).status).toBe(400);
    expect((await call(h, "GET", `/admin/audit?userId=${adminId}&limit=5`, { token: admin })).body.data.every((x: { user: { id: string } | null; impersonator: { id: string } | null }) => x.user?.id === adminId || x.impersonator?.id === adminId)).toBe(true);
  });
});

// ------------------------------------------------------------------------------------------------------------------
describe("metrics on hand-made data", () => {
  let XBC: string;
  let XBD: string;
  let XAG: string;
  const plan = async (currency: string, monthly: number, yearly: number) =>
    (
      await q(`INSERT INTO plans (code, name, price_monthly, price_yearly, currency, is_public, sort) VALUES ($1, $2, $3, $4, $5, false, 98) RETURNING id`, [
        `qa16_${currency.toLowerCase()}_${Date.now().toString(36)}`,
        `QA ${currency}`,
        monthly,
        yearly,
        currency,
      ])
    )[0].id as string;
  const sub = (s: Salon, planId: string | null, status: string, interval: string, quantity: number, createdAt = "2025-01-01T00:00:00Z", cancelledAt: string | null = null) =>
    q(`INSERT INTO subscriptions (tenant_id, provider, status, interval, quantity, plan_id, created_at, cancelled_at) VALUES ($1, 'stripe', $2, $3, $4, $5, $6, $7)`, [
      s.tenantId,
      status,
      interval,
      quantity,
      planId,
      createdAt,
      cancelledAt,
    ]);
  const invoice = (s: Salon, amount: string, status: string, at: string) =>
    q("INSERT INTO platform_invoices (tenant_id, amount, currency, status, issued_at, paid_at) VALUES ($1, $2, 'XAG', $3, $4, $5)", [s.tenantId, amount, status, at, status === "paid" ? at : null]);
  const metrics = async (month: string) => {
    await h.redis.del(`bf:admin:${adminId}`);
    return call(h, "GET", `/admin/metrics?month=${encodeURIComponent(month)}`, { token: admin });
  };

  beforeAll(async () => {
    XBC = await plan("XBC", 50, 480);
    XBD = await plan("XBD", 20, 240);
    XAG = await plan("XAG", 10, 100);
  });

  it("MRR: monthly and yearly, quantities, past_due in, trialing/cancelled/incomplete/deleted out, plan from the salon when the subscription has none, one row per currency", async () => {
    const ss: Salon[] = [];
    for (let i = 0; i < 9; i++) ss.push(await salon());
    await sub(ss[0]!, XBC, "active", "month", 3); // 150
    await sub(ss[1]!, XBC, "active", "year", 2); // 480/12*2 = 80
    await sub(ss[2]!, XBC, "past_due", "month", 1); // 50
    await sub(ss[3]!, XBC, "trialing", "month", 1); // 0
    await sub(ss[4]!, XBC, "cancelled", "month", 1, "2025-01-01T00:00:00Z", "2025-02-01T00:00:00Z"); // 0
    await sub(ss[5]!, XBC, "incomplete", "month", 1); // 0
    await sub(ss[6]!, XBD, "active", "year", 1); // 20
    await q("UPDATE tenants SET plan_id = $2 WHERE id = $1", [ss[7]!.tenantId, XBD]);
    await sub(ss[7]!, null, "active", "month", 1); // 20 via the salon's plan
    await sub(ss[8]!, XBC, "active", "month", 5); // deleted salon: 0
    await q("UPDATE tenants SET deleted_at = now() WHERE id = $1", [ss[8]!.tenantId]);
    const r = await metrics("2020-02");
    expect(r.status).toBe(200);
    const rows = Object.fromEntries(r.body.mrr.map((m: { currency: string; amount: number; subscriptions: number }) => [m.currency, m]));
    expect(rows.XBC).toEqual({ currency: "XBC", amount: 280, subscriptions: 3 });
    expect(rows.XBD).toEqual({ currency: "XBD", amount: 40, subscriptions: 2 });
    // Never a summed row, never a row without a currency.
    expect(r.body.mrr.every((m: { currency: string }) => /^[A-Z]{3}$/.test(m.currency))).toBe(true);
    expect(new Set(r.body.mrr.map((m: { currency: string }) => m.currency)).size).toBe(r.body.mrr.length);
    // MRR is "now": the month asked for doesn't change it.
    expect((await metrics("2019-07")).body.mrr).toEqual(r.body.mrr);
  });

  it("churn at the month's exact boundaries (UTC), and no payers → rate null", async () => {
    const p = [] as Salon[];
    for (let i = 0; i < 7; i++) p.push(await salon());
    await sub(p[0]!, XAG, "cancelled", "month", 1, "2018-05-01T00:00:00Z", "2018-06-01T00:00:00Z"); // paying, churned (first instant)
    await sub(p[1]!, XAG, "cancelled", "month", 1, "2018-05-01T00:00:00Z", "2018-07-01T00:00:00Z"); // paying, churned next month
    await sub(p[2]!, XAG, "past_due", "month", 1, "2018-05-31T23:59:59.999Z"); // paying, stays
    await sub(p[3]!, XAG, "active", "month", 1, "2018-06-01T00:00:00Z"); // started in the month: not paying at start
    await sub(p[4]!, XAG, "cancelled", "month", 1, "2018-04-01T00:00:00Z", "2018-05-31T23:59:59.999Z"); // gone before
    await sub(p[5]!, XAG, "cancelled", "month", 1, "2018-05-01T00:00:00Z", "2018-06-30T23:59:59.999Z"); // paying, churned (last instant)
    await sub(p[6]!, XAG, "trialing", "month", 1, "2018-05-01T00:00:00Z"); // trial: not paying
    const june = await metrics("2018-06");
    expect(june.body.churn).toEqual({ payingAtStart: 4, cancelled: 2, rate: 0.5 });
    const july = await metrics("2018-07");
    // At 1 July: p[1] (cancelled exactly then: still paying at the start), p[2], p[3]. Churned in July: p[1].
    expect(july.body.churn).toEqual({ payingAtStart: 3, cancelled: 1, rate: 0.3333 });
    const april = await metrics("2018-04");
    expect(april.body.churn).toEqual({ payingAtStart: 0, cancelled: 0, rate: null });
  });

  it("trial conversion: trials ending in the month (boundaries), paid > 0 at any time converts; 0 or unpaid doesn't; new paying = first paid invoice in the month", async () => {
    const t = [] as Salon[];
    for (let i = 0; i < 5; i++) t.push(await salon());
    const ends = ["2018-08-01T00:00:00Z", "2018-08-31T23:59:59.999Z", "2018-08-15T00:00:00Z", "2018-09-01T00:00:00Z", "2018-08-10T00:00:00Z"];
    for (let i = 0; i < 5; i++) await q("UPDATE tenants SET trial_ends_at = $2 WHERE id = $1", [t[i]!.tenantId, ends[i]]);
    await invoice(t[0]!, "10.00", "paid", "2018-08-02T00:00:00Z"); // converted, new paying in August
    await invoice(t[1]!, "0.00", "paid", "2018-08-31T00:00:00Z"); // 0: not converted
    await invoice(t[2]!, "50.00", "open", "2018-08-16T00:00:00Z"); // unpaid: not converted
    await invoice(t[3]!, "10.00", "paid", "2018-09-02T00:00:00Z"); // trial ended in September
    await invoice(t[4]!, "10.00", "paid", "2017-12-01T00:00:00Z"); // paid long before: converted, not new in August
    const aug = await metrics("2018-08");
    expect(aug.body.trials).toEqual({ ended: 4, converted: 2, rate: 0.5 });
    expect(aug.body.newPaying).toBe(1);
    const none = await metrics("2018-03");
    expect(none.body.trials).toEqual({ ended: 0, converted: 0, rate: null });
  });

  it("month= malformed: 400", async () => {
    for (const m of ["2019-3", "2019-00", "2019-13", "2019-03-01", "201903", "March", "", " 2019-03", "2019-03 ", "2019/03", "-2019-03", "+2019-03"]) {
      expect([m, (await metrics(m)).status]).toEqual([m, 400]);
    }
    await h.redis.del(`bf:admin:${adminId}`);
    expect((await call(h, "GET", "/admin/metrics?month=2019-01&month=2019-02", { token: admin })).status).toBe(400);
    expect((await call(h, "GET", "/admin/usage?month=2019-13", { token: admin })).status).toBe(400);
  });

  it("a year before 2000 is 400 (review fix: 0050-01 was read as 1950); 2000-01 is the first month", async () => {
    // Changed: was a probe accepting 400 or the right range; Dev B now refuses years < ADMIN_MIN_YEAR (2000).
    for (const m of ["0050-01", "0000-01", "1999-12"]) {
      expect([m, (await metrics(m)).status]).toEqual([m, 400]);
      await h.redis.del(`bf:admin:${adminId}`);
      expect([m, (await call(h, "GET", `/admin/usage?month=${m}`, { token: admin })).status]).toEqual([m, 400]);
    }
    const first = await metrics("2000-01");
    expect([first.status, first.body.from]).toEqual([200, "2000-01-01T00:00:00.000Z"]);
  });

  it("a month that hasn't started is 400 (review fix); this month is fine", async () => {
    // Changed: was a probe expecting no churn rate for 2999-12; Dev B now refuses future months (MONTH_IN_FUTURE).
    const now = new Date();
    const ym = (d: Date) => `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
    const next = ym(new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)));
    for (const m of ["2999-12", next]) {
      expect([m, (await metrics(m)).status]).toEqual([m, 400]);
      await h.redis.del(`bf:admin:${adminId}`);
      expect([m, (await call(h, "GET", `/admin/usage?month=${m}`, { token: admin })).status]).toEqual([m, 400]);
    }
    expect((await metrics(ym(now))).status).toBe(200);
  });
});

// ------------------------------------------------------------------------------------------------------------------
describe("usage on hand-made data", () => {
  let seq = 0;
  const aiCall = (s: Salon, at: string, over: { answeredBy?: string | null; answered?: boolean; durationS?: number | null; status?: string; deleted?: boolean } = {}) =>
    q(
      `INSERT INTO calls (tenant_id, direction, from_e164, to_e164, provider, provider_call_sid, status, answered_by, answered_at, created_at, duration_s, deleted_at)
       VALUES ($1, 'inbound', '+14165550101', '+14165550100', 'twilio', $2, $3, $4, $5, $6, $7, $8)`,
      [s.tenantId, `CA-qa16-${process.pid}-${++seq}`, over.status ?? "completed", over.answeredBy === undefined ? "ai" : over.answeredBy, over.answered === false ? null : at, at, over.durationS ?? null, over.deleted ? at : null],
    );
  const usage = async (month: string) => {
    await h.redis.del(`bf:admin:${adminId}`);
    return call(h, "GET", `/admin/usage?month=${month}`, { token: admin });
  };

  it("AI minutes: answered by the AI only (no machine, no transfer to the salon, no deleted call); month boundaries exact; seconds → minutes to 1 decimal", async () => {
    const s = await salon();
    await aiCall(s, "2017-05-01T00:00:00Z", { durationS: 61 }); // first instant: in
    await aiCall(s, "2017-05-31T23:59:59.999Z", { durationS: 2 }); // last instant: in
    await aiCall(s, "2017-06-01T00:00:00Z", { durationS: 600 }); // next month
    await aiCall(s, "2017-04-30T23:59:59.999Z", { durationS: 600 }); // previous month
    await aiCall(s, "2017-05-10T00:00:00Z", { answeredBy: "machine", durationS: 300 });
    await aiCall(s, "2017-05-10T01:00:00Z", { answeredBy: "salon", durationS: 300 });
    await aiCall(s, "2017-05-10T02:00:00Z", { durationS: 300, deleted: true });
    await aiCall(s, "2017-05-10T03:00:00Z", { answered: false, answeredBy: null, durationS: 0, status: "no_answer" });
    await aiCall(s, "2017-05-10T04:00:00Z", { answeredBy: null, durationS: 10 }); // answered, nobody named: the AI (not 'salon')
    const r = await usage("2017-05");
    expect(r.status).toBe(200);
    const row = r.body.data.find((x: { tenant: { id: string } }) => x.tenant.id === s.tenantId);
    expect(row.voice).toEqual({ calls: 3, seconds: 73, minutes: 1.2 });
  });

  it("WhatsApp: one salon charged in two currencies (and one unknown) gets one line each; totals per currency, never summed", async () => {
    const a = await salon();
    const b = await salon();
    const day = (s: Salon, d: string, cat: string, cost: string, cur: string | null) =>
      q("INSERT INTO wa_cost_days (tenant_id, day, category, pricing_type, volume, cost, currency) VALUES ($1, $2, $3, 'regular', 1, $4, $5)", [s.tenantId, d, cat, cost, cur]);
    await day(a, "2017-07-01", "utility", "1.1000", "USD");
    await day(a, "2017-07-02", "utility", "2.0000", "INR");
    await day(a, "2017-07-03", "marketing", "0.0001", "USD");
    await day(a, "2017-07-04", "utility", "5.0000", null);
    await day(b, "2017-07-31", "utility", "3.0000", "USD");
    await day(b, "2017-08-01", "utility", "99.0000", "USD");
    const r = await usage("2017-07");
    const ra = r.body.data.find((x: { tenant: { id: string } }) => x.tenant.id === a.tenantId);
    const rb = r.body.data.find((x: { tenant: { id: string } }) => x.tenant.id === b.tenantId);
    expect(ra.whatsapp.charges).toEqual(
      expect.arrayContaining([
        { currency: "USD", amount: 1.1001 },
        { currency: "INR", amount: 2 },
        { currency: null, amount: 5 },
      ]),
    );
    expect(ra.whatsapp.charges).toHaveLength(3);
    expect(rb.whatsapp.charges).toEqual([{ currency: "USD", amount: 3 }]);
    const totals = Object.fromEntries(r.body.totals.whatsapp.charges.map((c: { currency: string | null; amount: number }) => [String(c.currency), c.amount]));
    expect(totals).toEqual({ USD: 4.1001, INR: 2, null: 5 });
  });
});

// ------------------------------------------------------------------------------------------------------------------
describe("announcements", () => {
  const iso = (ms: number) => new Date(Date.now() + ms).toISOString();
  const MIN = 60_000;
  const mine = async (token: string) => (await call(h, "GET", "/announcements", { token })).body.data as Array<{ id: string; title: string; body: string }>;
  const make = async (body: Record<string, unknown>) => {
    await h.redis.del(`bf:admin:${adminId}`);
    return call(h, "POST", "/admin/announcements", { token: admin, body });
  };

  it("scheduled (future) and expired (ends exactly now or before) are hidden; one ending a moment from now is live", async () => {
    const t = tag();
    const fut = await make({ title: `${t} future`, body: "b", startsAt: iso(5 * MIN) });
    const exp = await make({ title: `${t} expired`, body: "b", startsAt: iso(-10 * MIN), endsAt: iso(-1) });
    const live = await make({ title: `${t} live`, body: "b", startsAt: iso(-10 * MIN), endsAt: iso(10 * MIN) });
    expect([fut.body.state, exp.body.state, live.body.state]).toEqual(["scheduled", "ended", "live"]);
    for (const tok of [glowOwner, manager, staff.token, admin]) {
      expect((await mine(tok)).map((a) => a.title).filter((x) => x.startsWith(t))).toEqual([`${t} live`]);
    }
  });

  it("dismissed per user; others still see it; a deleted, a nonexistent or a malformed id can't be dismissed", async () => {
    const t = tag();
    const a = await make({ title: t, body: "b", startsAt: iso(-MIN) });
    expect((await call(h, "POST", `/announcements/${a.body.id}/dismiss`, { token: staff.token })).status).toBe(204);
    expect((await mine(staff.token)).map((x) => x.id)).not.toContain(a.body.id);
    expect((await mine(glowOwner)).map((x) => x.id)).toContain(a.body.id);
    expect((await mine(manager)).map((x) => x.id)).toContain(a.body.id);
    expect((await call(h, "POST", `/announcements/${NIL}/dismiss`, { token: staff.token })).status).toBe(404);
    expect((await call(h, "POST", "/announcements/not-a-uuid/dismiss", { token: staff.token })).status).toBe(400);
    await call(h, "DELETE", `/admin/announcements/${a.body.id}`, { token: admin });
    expect((await call(h, "POST", `/announcements/${a.body.id}/dismiss`, { token: glowOwner })).status).toBe(404);
    // The dismissal went with the announcement.
    expect(Number((await q("SELECT count(*)::int AS n FROM announcement_dismissals WHERE announcement_id = $1", [a.body.id]))[0].n)).toBe(0);
  });

  it("a user can't dismiss for someone else (no user id is taken from the body or query)", async () => {
    const t = tag();
    const a = await make({ title: t, body: "b", startsAt: iso(-MIN) });
    await call(h, "POST", `/announcements/${a.body.id}/dismiss?userId=${glowOwnerId}`, { token: staff.token, body: { userId: glowOwnerId } });
    expect((await mine(glowOwner)).map((x) => x.id)).toContain(a.body.id);
    const rows = await q("SELECT user_id FROM announcement_dismissals WHERE announcement_id = $1", [a.body.id]);
    expect(rows.map((x) => x.user_id)).toEqual([staffId]);
    await call(h, "DELETE", `/admin/announcements/${a.body.id}`, { token: admin });
  });

  it("HTML and script are kept and answered as text; very long and multi-byte text at the limits", async () => {
    const title = `<script>alert(1)</script>${tag()}`.slice(0, 120);
    const body = `<img src=x onerror=alert(1)>&amp;<iframe src="javascript:alert(2)"></iframe> ‮evil‬`;
    const a = await make({ title, body, startsAt: iso(-MIN) });
    expect(a.status).toBe(201);
    const seen = (await mine(glowOwner)).find((x) => x.id === a.body.id)!;
    expect(seen).toMatchObject({ title, body });
    const exact = await make({ title: "t".repeat(120), body: "é".repeat(2000), startsAt: iso(-MIN) });
    expect(exact.status).toBe(201);
    expect(exact.body.body).toHaveLength(2000);
    const emoji = await make({ title: "💇".repeat(60), body: "💇".repeat(1000), startsAt: iso(-MIN) });
    expect(emoji.status).toBe(201);
    expect((await make({ title: "t".repeat(121), body: "b", startsAt: iso(-MIN) })).status).toBe(400);
    expect((await make({ title: "t", body: "b".repeat(2001), startsAt: iso(-MIN) })).status).toBe(400);
    expect((await make({ title: "   ", body: "b", startsAt: iso(-MIN) })).status).toBe(400);
    // Surrounding spaces are trimmed (2000 chars + spaces is fine).
    const padded = await make({ title: "  pad  ", body: ` ${"p".repeat(2000)} `, startsAt: iso(-MIN) });
    expect([padded.status, padded.body.title, padded.body.body.length]).toEqual([201, "pad", 2000]);
    for (const x of [a, exact, emoji, padded]) await call(h, "DELETE", `/admin/announcements/${x.body.id}`, { token: admin });
  });

  it("wrong types and odd dates are refused", async () => {
    for (const body of [
      { title: 1, body: "b", startsAt: iso(0) },
      { title: "t", body: ["b"], startsAt: iso(0) },
      { title: "t", body: "b", startsAt: 1700000000000 },
      { title: "t", body: "b", startsAt: iso(0), endsAt: iso(0) },
      { title: "t", body: "b", startsAt: "2026-02-30T00:00:00Z" },
      { title: "t", body: "b" },
    ]) {
      expect([JSON.stringify(body).slice(0, 60), (await make(body)).status]).toEqual([JSON.stringify(body).slice(0, 60), 400]);
    }
  });
});

// ------------------------------------------------------------------------------------------------------------------
describe("feature flags", () => {
  const patch = async (tenantId: string, body: unknown) => {
    await h.redis.del(`bf:admin:${adminId}`);
    return call(h, "PATCH", `/admin/tenants/${tenantId}/flags`, { token: admin, body });
  };

  it("unknown keys and wrong value types are refused; nothing changes", async () => {
    const s = await salon();
    for (const body of [
      { flags: { early_access: "true" } },
      { flags: { early_access: 1 } },
      { flags: { early_access: null } },
      { flags: { Early_Access: true } },
      { flags: { early_access: true, unknown_flag: true } },
      { flags: { __proto__: true } },
      { flags: [true] },
      { flags: "early_access" },
      { flags: null },
      {},
      { early_access: true },
    ]) {
      const r = await patch(s.tenantId, body);
      expect([JSON.stringify(body), r.status]).toEqual([JSON.stringify(body), 400]);
    }
    expect((await q("SELECT feature_flags FROM tenants WHERE id = $1", [s.tenantId]))[0].feature_flags).toEqual({});
    expect(Number((await q("SELECT count(*)::int AS n FROM audit_logs WHERE tenant_id = $1 AND action = 'admin.tenant.flags_changed'", [s.tenantId]))[0].n)).toBe(0);
  });

  it("a stored non-true value reads as off (featureOn: only === true) and isn't listed as on", async () => {
    const s = await salon();
    await q(`UPDATE tenants SET feature_flags = '{"early_access": "true"}'::jsonb WHERE id = $1`, [s.tenantId]);
    const d = await call(h, "GET", `/admin/tenants/${s.tenantId}`, { token: admin });
    expect(d.body.flags.find((f: { key: string }) => f.key === "early_access").enabled).toBe(false);
    const o = await call(h, "GET", "/admin/flags", { token: admin });
    expect(o.body.data.find((f: { key: string }) => f.key === "early_access").tenants.map((t: { id: string }) => t.id)).not.toContain(s.tenantId);
  });

  it("a salon can't set its own flags through any salon route", async () => {
    const s = await salon();
    const sneaky = { featureFlags: { early_access: true }, feature_flags: { early_access: true } };
    await call(h, "PATCH", "/business", { token: s.token, body: { name: "Sneaky", ...sneaky } });
    await call(h, "PATCH", "/onboarding", { token: s.token, body: { step: "business", data: { name: "Sneaky", ...sneaky } } });
    await call(h, "PATCH", "/me", { token: s.token, body: { name: "Sneaky Owner", ...sneaky } });
    await call(h, "PATCH", `/admin/tenants/${s.tenantId}/flags`, { token: s.token, body: { flags: { early_access: true } } });
    expect((await q("SELECT feature_flags FROM tenants WHERE id = $1", [s.tenantId]))[0].feature_flags).toEqual({});
    // A new salon made by the same owner with flags in the body starts with none.
    const created = await call(h, "POST", "/tenants", { token: s.token, body: { businessName: `Sneaky two ${tag()}`, timezone: "Asia/Kolkata", ...sneaky } });
    if (created.status < 300) {
      const id = created.body.tenant?.id ?? created.body.id;
      expect((await q("SELECT feature_flags FROM tenants WHERE id = $1", [id]))[0].feature_flags).toEqual({});
    }
    // Nor through the session payload (it doesn't hand flags to the client to echo back).
    const me = await call(h, "GET", "/me", { token: s.token });
    expect(JSON.stringify(me.body)).not.toContain("early_access");
  });

  it("toggling on a deleted salon is 404 and writes nothing", async () => {
    const s = await salon();
    await q("UPDATE tenants SET deleted_at = now() WHERE id = $1", [s.tenantId]);
    expect((await patch(s.tenantId, { flags: { early_access: true } })).status).toBe(404);
    expect((await q("SELECT feature_flags FROM tenants WHERE id = $1", [s.tenantId]))[0].feature_flags).toEqual({});
    expect((await call(h, "GET", `/admin/tenants/${s.tenantId}`, { token: admin })).status).toBe(404);
  });
});
