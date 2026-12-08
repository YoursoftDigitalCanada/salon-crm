// Phase 16 (Dev B): impersonation (PLAN.md §2A "impersonate (audited)", acceptance #13). A platform admin acts as a
// salon's owner (or a chosen member) for a short time: the start, the stop and every write meanwhile are audited
// with both people; the session can't reach credentials, other salons or the admin routes; after a stop or at its
// expiry the token is dead; another platform admin can never be impersonated.
import { createPrisma, type PrismaClient } from "@salon/db";
import type { Logger } from "@nestjs/common";
import { Queue } from "bullmq";
import { LiveImpersonations } from "../src/common/impersonation";
import { currentImpersonator, impersonationScope } from "../src/common/impersonation-context";
import { connectionFromUrl, openQueue } from "../src/infra/queues";
import { ImpersonationService } from "../src/modules/admin/impersonation.service";
import { call, DEMO, type Harness, joinAs, login, loginAs, openHarness, PASSWORD, setDemoPasswords } from "./support";

let h: Harness;
let platform: PrismaClient;
let admin: string;
let adminCookie: string;
let adminId: string;
let ownerId: string;
let ownerHashBefore: string | null;

const GLOW = DEMO.glow.id;
const URBAN = DEMO.urban.id;

async function start(body: Record<string, unknown> = { reason: "support ticket 42" }, tenant: string = GLOW) {
  return call(h, "POST", `/admin/tenants/${tenant}/impersonate`, { token: admin, body });
}

beforeAll(async () => {
  h = await openHarness({ DATABASE_PLATFORM_URL: process.env.TEST_PLATFORM_URL! });
  platform = createPrisma({ url: process.env.TEST_PLATFORM_URL!, poolMax: 2 });
  await setDemoPasswords(h);
  const hash = (await h.prisma.user.findFirstOrThrow({ where: { email: DEMO.users.glowOwner } })).passwordHash;
  await h.prisma.user.updateMany({ where: { email: DEMO.platformAdmin }, data: { passwordHash: hash } });
  const l = await login(h, DEMO.platformAdmin, PASSWORD);
  admin = l.token;
  adminCookie = l.cookie;
  adminId = (await h.prisma.user.findFirstOrThrow({ where: { email: DEMO.platformAdmin } })).id;
  // The admin's rate-limit buckets start empty (other admin spec files ran just before, in the same minute).
  await h.redis.del(`bf:admin:${adminId}`, `bf:admin-impersonate:${adminId}`);
  ownerId = (await h.prisma.user.findFirstOrThrow({ where: { email: DEMO.users.glowOwner } })).id;
  ownerHashBefore = hash;
});
afterAll(async () => {
  await platform?.$disconnect();
  await h?.close();
});

describe("impersonation", () => {
  it("start: a session as the salon's owner, marked with who is really acting, short, one salon only; audited", async () => {
    const r = await start();
    expect(r.status).toBe(201);
    expect(r.body.user).toMatchObject({ id: ownerId, email: DEMO.users.glowOwner, isPlatformAdmin: false });
    expect(r.body.tenant).toMatchObject({ id: GLOW, role: "owner" });
    expect(r.body.tenants.map((t: { id: string }) => t.id)).toEqual([GLOW]);
    expect(r.body.impersonation).toMatchObject({ by: { id: adminId, email: DEMO.platformAdmin, name: "Platform Admin" }, sessionId: expect.any(String) });
    expect(r.body.expiresIn).toBeGreaterThan(14 * 60);
    expect(r.body.expiresIn).toBeLessThanOrEqual(15 * 60);
    // The token says so too (imp = the admin), and expires with the session.
    const claims = JSON.parse(Buffer.from(r.body.accessToken.split(".")[1], "base64url").toString());
    expect(claims).toMatchObject({ sub: ownerId, tid: GLOW, imp: adminId, sid: r.body.impersonation.sessionId });
    expect(claims.exp * 1000).toBeLessThanOrEqual(Date.parse(r.body.impersonation.expiresAt) + 1000);
    // No refresh cookie: nothing outlives the session.
    expect(r.headers["set-cookie"]).toBeUndefined();
    // Nothing secret in the answer.
    expect(JSON.stringify(r.body)).not.toMatch(/password|\$argon2|totp_secret/i);

    const row = await platform.impersonationSession.findUniqueOrThrow({ where: { id: r.body.impersonation.sessionId } });
    expect(row).toMatchObject({ tenantId: GLOW, adminUserId: adminId, targetUserId: ownerId, reason: "support ticket 42", endedAt: null });
    const started = await platform.auditLog.findFirstOrThrow({ where: { action: "admin.impersonation.started", entityId: ownerId }, orderBy: { createdAt: "desc" } });
    expect(started).toMatchObject({ tenantId: GLOW, userId: adminId, impersonatorId: null, entity: "user" });
    expect(started.diff).toMatchObject({ sessionId: row.id, targetUserId: ownerId, reason: "support ticket 42", role: "owner" });

    const banner = await call(h, "GET", "/impersonation", { token: r.body.accessToken });
    expect(banner.body.impersonation).toMatchObject({ sessionId: row.id, by: { id: adminId, email: DEMO.platformAdmin } });
    expect((await call(h, "GET", "/impersonation", { token: admin })).body.impersonation).toBeNull();
    await call(h, "POST", "/impersonation/stop", { token: r.body.accessToken });
  });

  it("act: a write is audited with both identities (the member as user, the admin as impersonator)", async () => {
    const r = await start();
    const tok = r.body.accessToken as string;
    const created = await call(h, "POST", "/clients", { token: tok, body: { firstName: "Impersonated", lastName: "Write", phone: "+919811100042" } });
    expect(created.status).toBe(201);
    const row = await platform.auditLog.findFirstOrThrow({ where: { tenantId: GLOW, entity: "client", entityId: created.body.id } });
    expect(row).toMatchObject({ userId: ownerId, impersonatorId: adminId });
    const req = await platform.auditLog.findFirstOrThrow({ where: { action: "impersonation.request", entityId: r.body.impersonation.sessionId, diff: { path: ["route"], equals: "/api/v1/clients" } } });
    expect(req).toMatchObject({ tenantId: GLOW, userId: ownerId, impersonatorId: adminId, diff: { method: "POST", route: "/api/v1/clients", outcome: "ok" } });
    // Reads work and aren't logged per request.
    expect((await call(h, "GET", `/clients/${created.body.id}`, { token: tok })).status).toBe(200);
    // The owner's own (non-impersonated) writes stay plain.
    const own = await loginAs(h, DEMO.users.glowOwner, GLOW);
    const mine = await call(h, "POST", "/clients", { token: own, body: { firstName: "Own", lastName: "Write", phone: "+919811100043" } });
    expect((await platform.auditLog.findFirstOrThrow({ where: { tenantId: GLOW, entity: "client", entityId: mine.body.id } })).impersonatorId).toBeNull();
    await call(h, "POST", "/impersonation/stop", { token: tok });
  });

  it("the salon sees support acted: 'Platform support (as <member>)' in its Activity feed and in the audit views", async () => {
    const r = await start();
    const tok = r.body.accessToken as string;
    const created = await call(h, "POST", "/clients", { token: tok, body: { firstName: "Support", lastName: "Made", phone: "+919811100045" } });
    expect(created.status).toBe(201);
    await call(h, "POST", "/impersonation/stop", { token: tok });
    const own = await loginAs(h, DEMO.users.glowOwner, GLOW);
    const mine = await call(h, "POST", "/clients", { token: own, body: { firstName: "Owner", lastName: "Made", phone: "+919811100046" } });
    const ownerName = (await platform.user.findUniqueOrThrow({ where: { id: ownerId }, select: { name: true } })).name;

    const feed = (await call(h, "GET", "/activity?limit=100", { token: own })).body.data as Array<{ entityId: string | null; action: string; who: { id: string; name: string; support?: boolean } | null }>;
    expect(feed.find((a) => a.entityId === created.body.id)!.who).toEqual({ id: ownerId, name: `Platform support (as ${ownerName})`, support: true });
    expect(feed.find((a) => a.entityId === mine.body.id)!.who).toEqual({ id: ownerId, name: ownerName });
    // The per-request rows aren't shown twice in the salon's feed (the change itself is).
    expect(feed.some((a) => a.action.startsWith("impersonation."))).toBe(false);

    const audit = (await call(h, "GET", `/admin/audit?tenantId=${GLOW}&action=client.&limit=50`, { token: admin })).body.data as Array<{ entityId: string | null; actor: string | null }>;
    expect(audit.find((a) => a.entityId === created.body.id)!.actor).toBe(`Platform support (as ${ownerName})`);
    expect(audit.find((a) => a.entityId === mine.body.id)!.actor).toBe(ownerName);
    const detail = (await call(h, "GET", `/admin/tenants/${GLOW}`, { token: admin })).body.recentAudit as Array<{ action: string; entityId: string | null; actor: string | null }>;
    const supported = detail.filter((a) => a.action.startsWith("client.") && a.entityId === created.body.id);
    expect(supported.map((a) => a.actor)).toEqual([`Platform support (as ${ownerName})`]);
  });

  it("can't change the member's credentials, profile, salons or devices, nor reach /admin; refusals are audited", async () => {
    const r = await start();
    const tok = r.body.accessToken as string;
    const refused: Array<["GET" | "POST" | "PATCH" | "DELETE", string, unknown?]> = [
      ["PATCH", "/me", { newPassword: "a whole new password", currentPassword: PASSWORD }],
      ["PATCH", "/me", { name: "Renamed" }],
      ["POST", "/auth/2fa/setup"],
      ["POST", "/auth/2fa/disable", { code: "123456" }],
      ["GET", "/auth/sessions"],
      ["DELETE", "/auth/sessions"],
      ["POST", "/auth/verify-email/resend"],
      ["POST", "/me/switch-tenant", { tenantId: URBAN }],
      ["POST", "/tenants", { businessName: "Another" }],
      ["POST", "/push/subscribe", { endpoint: "https://push.example/x", keys: { p256dh: "x", auth: "y" } }],
    ];
    for (const [m, p, body] of refused) {
      const res = await call(h, m, p, { token: tok, body });
      expect([m, p, res.status, res.body?.error?.code]).toEqual([m, p, 403, "IMPERSONATION_FORBIDDEN"]);
    }
    // The admin routes answer an impersonation token as anyone who isn't an admin: 404 (QA item 1; was 403 here).
    for (const [m, p, body] of [["GET", "/admin/tenants"], ["POST", `/admin/tenants/${GLOW}/impersonate`, { reason: "chain" }]] as Array<["GET" | "POST", string, unknown?]>) {
      const res = await call(h, m, p, { token: tok, body });
      expect([m, p, res.status, res.body?.error?.code]).toEqual([m, p, 404, "NOT_FOUND"]);
    }
    const owner = await h.prisma.user.findUniqueOrThrow({ where: { id: ownerId } });
    expect(owner.passwordHash).toBe(ownerHashBefore);
    expect(owner.name).toBe("Meera Kapoor");
    expect(owner.totpSecretEnc).toBeNull();
    const audited = await platform.auditLog.findMany({ where: { action: "impersonation.request", entityId: r.body.impersonation.sessionId } });
    expect(audited.map((x) => x.diff)).toEqual(expect.arrayContaining([expect.objectContaining({ method: "PATCH", route: "/api/v1/me", outcome: 403 })]));
    // The refresh cookie route answers with the admin's own session: impersonation never leaks into it.
    const back = await call(h, "POST", "/auth/refresh", { cookie: adminCookie, body: {} });
    expect(back.status).toBe(200);
    expect(back.body.user.id).toBe(adminId);
    expect(back.body.impersonation).toBeUndefined();
    adminCookie = back.cookies.rt!.value;
    await call(h, "POST", "/impersonation/stop", { token: tok });
  });

  it("stop: the token is dead at once, the session ended, audited; stopping again is refused", async () => {
    const r = await start();
    const tok = r.body.accessToken as string;
    const sid = r.body.impersonation.sessionId as string;
    expect((await call(h, "GET", "/clients", { token: tok })).status).toBe(200);
    const stop = await call(h, "POST", "/impersonation/stop", { token: tok });
    expect(stop.status).toBe(204);
    expect((await call(h, "GET", "/clients", { token: tok })).status).toBe(401);
    expect((await call(h, "POST", "/clients", { token: tok, body: { firstName: "After", phone: "+919811100044" } })).status).toBe(401);
    expect((await call(h, "POST", "/impersonation/stop", { token: tok })).status).toBe(401);
    const row = await platform.impersonationSession.findUniqueOrThrow({ where: { id: sid } });
    expect(row.endedAt).not.toBeNull();
    expect(row.endReason).toBe("stopped");
    const stopped = await platform.auditLog.findFirstOrThrow({ where: { action: "admin.impersonation.stopped", diff: { path: ["sessionId"], equals: sid } } });
    expect(stopped).toMatchObject({ tenantId: GLOW, userId: adminId, impersonatorId: null, entityId: ownerId });
    // The admin's own token is untouched.
    expect((await call(h, "GET", "/admin/tenants", { token: admin })).status).toBe(200);
  });

  it("stop from the panel (a session left open elsewhere): the token is dead; listed as ended", async () => {
    const r = await start();
    const tok = r.body.accessToken as string;
    const sid = r.body.impersonation.sessionId as string;
    const live = await call(h, "GET", `/admin/impersonations?tenantId=${GLOW}&live=1`, { token: admin });
    expect(live.body.data.map((x: { id: string }) => x.id)).toContain(sid);
    const s = await call(h, "POST", `/admin/impersonations/${sid}/stop`, { token: admin });
    expect(s.status).toBe(200);
    expect(s.body).toMatchObject({ id: sid, state: "ended", endReason: "stopped_by_admin", admin: { id: adminId }, target: { id: ownerId } });
    expect((await call(h, "GET", "/clients", { token: tok })).status).toBe(401);
    expect((await call(h, "POST", `/admin/impersonations/${sid}/stop`, { token: admin })).status).toBe(409);
    expect((await call(h, "GET", `/admin/impersonations?tenantId=${GLOW}&live=1`, { token: admin })).body.data.map((x: { id: string }) => x.id)).not.toContain(sid);
  });

  it("expired: once the session's time is up the token is refused, and the panel lists it as expired", async () => {
    const r = await start();
    const tok = r.body.accessToken as string;
    const sid = r.body.impersonation.sessionId as string;
    // The session's clock runs out (Redis TTL, set to the session's end): simulate the end now.
    await h.redis.pexpire(`imp:live:${sid}`, 1);
    await new Promise((res) => setTimeout(res, 30));
    expect((await call(h, "GET", "/clients", { token: tok })).status).toBe(401);
    await h.owner.query(`UPDATE impersonation_sessions SET started_at = now() - interval '20 minutes', expires_at = now() - interval '5 minutes' WHERE id = $1`, [sid]);
    const list = await call(h, "GET", `/admin/impersonations?tenantId=${GLOW}`, { token: admin });
    expect(list.body.data.find((x: { id: string }) => x.id === sid)).toMatchObject({ state: "expired", endedAt: null });
    // Its TTL was the session's length.
    const r2 = await start();
    const ttl = await h.redis.ttl(`imp:live:${r2.body.impersonation.sessionId}`);
    expect(ttl).toBeGreaterThan(14 * 60);
    expect(ttl).toBeLessThanOrEqual(15 * 60);
    await call(h, "POST", "/impersonation/stop", { token: r2.body.accessToken });
  });

  it("a chosen member; never another platform admin, a non-member, a disabled member, or by a non-admin", async () => {
    const owner = await loginAs(h, DEMO.users.glowOwner, GLOW);
    const recep = await joinAs(h, owner, "receptionist");
    const recepId = (await h.prisma.user.findFirstOrThrow({ where: { email: recep.email } })).id;
    const asRecep = await start({ userId: recepId, reason: "check the front desk view" });
    expect(asRecep.status).toBe(201);
    expect(asRecep.body.tenant.role).toBe("receptionist");
    // The receptionist's permissions apply (no settings), as for the receptionist.
    expect((await call(h, "PATCH", "/business", { token: asRecep.body.accessToken, body: { name: "x" } })).status).toBe(403);
    await call(h, "POST", "/impersonation/stop", { token: asRecep.body.accessToken });

    // A salon member who is also a platform admin.
    await h.prisma.user.update({ where: { id: recepId }, data: { isPlatformAdmin: true } });
    const asAdmin = await start({ userId: recepId, reason: "should fail" });
    expect([asAdmin.status, asAdmin.body.error.code]).toEqual([403, "CANNOT_IMPERSONATE_ADMIN"]);
    await h.prisma.user.update({ where: { id: recepId }, data: { isPlatformAdmin: false } });

    const urbanOwnerId = (await h.prisma.user.findFirstOrThrow({ where: { email: DEMO.users.urbanOwner } })).id;
    const notMember = await start({ userId: urbanOwnerId, reason: "wrong salon" });
    expect([notMember.status, notMember.body.error.code]).toEqual([404, "NO_MEMBER"]);

    await h.owner.query(`UPDATE memberships SET status = 'disabled' WHERE tenant_id = $1 AND user_id = $2`, [GLOW, recepId]);
    expect((await start({ userId: recepId, reason: "disabled" })).status).toBe(404);

    expect((await start({ reason: "x" })).status).toBe(400);
    expect((await start({ reason: "fine reason" }, "00000000-0000-4000-8000-000000000000")).status).toBe(404);
    expect((await call(h, "POST", `/admin/tenants/${GLOW}/impersonate`, { token: owner, body: { reason: "owner tries" } })).status).toBe(404);
    const sessionsByOthers = await platform.impersonationSession.count({ where: { adminUserId: { not: adminId } } });
    expect(sessionsByOthers).toBe(0);
  });

  it("is rate-limited per admin", async () => {
    await h.redis.set(`bf:admin-impersonate:${adminId}`, "20", "EX", 60);
    try {
      expect((await start()).status).toBe(429);
    } finally {
      await h.redis.del(`bf:admin-impersonate:${adminId}`);
    }
  });

  it("a demoted (or deleted) admin's impersonation token dies at once", async () => {
    const r = await start();
    const tok = r.body.accessToken as string;
    expect((await call(h, "GET", "/clients", { token: tok })).status).toBe(200);
    await h.prisma.user.update({ where: { id: adminId }, data: { isPlatformAdmin: false } });
    try {
      expect((await call(h, "GET", "/clients", { token: tok })).status).toBe(401);
    } finally {
      await h.prisma.user.update({ where: { id: adminId }, data: { isPlatformAdmin: true } });
    }
    await h.owner.query(`UPDATE users SET deleted_at = now() WHERE id = $1`, [adminId]);
    try {
      expect((await call(h, "GET", "/clients", { token: tok })).status).toBe(401);
    } finally {
      await h.owner.query(`UPDATE users SET deleted_at = NULL WHERE id = $1`, [adminId]);
    }
    expect((await call(h, "GET", "/clients", { token: tok })).status).toBe(200);
    await call(h, "POST", "/impersonation/stop", { token: tok });
  });

  it("a session ended in the database is refused even if its Redis key survived (row checked, cached ≤ 5 s)", async () => {
    const r = await start();
    const tok = r.body.accessToken as string;
    const sid = r.body.impersonation.sessionId as string;
    await h.owner.query(`UPDATE impersonation_sessions SET ended_at = now(), end_reason = 'stopped_by_admin' WHERE id = $1`, [sid]);
    await new Promise((res) => setTimeout(res, 5_100));
    expect(await h.redis.get(`imp:live:${sid}`)).toBe(adminId);
    expect((await call(h, "GET", "/clients", { token: tok })).status).toBe(401);
    await h.redis.del(`imp:live:${sid}`);
  });

  it("stop when Redis fails: 500, and the session stays live (never ended while its token still works)", async () => {
    const r = await start();
    const tok = r.body.accessToken as string;
    const sid = r.body.impersonation.sessionId as string;
    const live = h.app.get(LiveImpersonations);
    const spy = jest.spyOn(live, "end").mockRejectedValue(new Error("redis down"));
    try {
      expect((await call(h, "POST", "/impersonation/stop", { token: tok })).status).toBe(500);
      expect((await call(h, "POST", `/admin/impersonations/${sid}/stop`, { token: admin })).status).toBe(500);
    } finally {
      spy.mockRestore();
    }
    expect((await platform.impersonationSession.findUniqueOrThrow({ where: { id: sid }, select: { endedAt: true } })).endedAt).toBeNull();
    expect((await call(h, "GET", "/clients", { token: tok })).status).toBe(200);
    expect((await call(h, "POST", "/impersonation/stop", { token: tok })).status).toBe(204);
  });

  it("refused starts are audited too: no member, an admin target, an unknown salon, 429", async () => {
    const since = new Date();
    const urbanOwnerId = (await h.prisma.user.findFirstOrThrow({ where: { email: DEMO.users.urbanOwner } })).id;
    expect((await start({ userId: urbanOwnerId, reason: "wrong salon again" })).status).toBe(404);
    expect((await start({ reason: "nowhere" }, "00000000-0000-4000-8000-000000000000")).status).toBe(404);
    await h.redis.set(`bf:admin-impersonate:${adminId}`, "20", "EX", 60);
    try {
      expect((await start({ reason: "too many" })).status).toBe(429);
    } finally {
      await h.redis.del(`bf:admin-impersonate:${adminId}`);
    }
    const rows = await platform.auditLog.findMany({ where: { action: "admin.impersonation.refused", userId: adminId, createdAt: { gte: since } }, orderBy: { createdAt: "asc" }, select: { tenantId: true, diff: true } });
    expect(rows.map((x) => [x.tenantId, (x.diff as { status: number; code: string | null }).status, (x.diff as { code: string | null }).code])).toEqual([
      [GLOW, 404, "NO_MEMBER"],
      [null, 404, "NOT_FOUND"],
      [GLOW, 429, expect.any(String)],
    ]);
  });

  it("a write the guard refuses (permission 403, read-only salon 402) still leaves an impersonation.request row", async () => {
    const owner = await loginAs(h, DEMO.users.glowOwner, GLOW);
    const recep = await joinAs(h, owner, "receptionist");
    const recepId = (await h.prisma.user.findFirstOrThrow({ where: { email: recep.email } })).id;
    const r = await start({ userId: recepId, reason: "front desk refusals" });
    const tok = r.body.accessToken as string;
    const sid = r.body.impersonation.sessionId as string;
    expect((await call(h, "PATCH", "/business", { token: tok, body: { name: "x" } })).status).toBe(403);
    const mc = async () => {
      const keys = await h.redis.keys(`mc:${GLOW}:*`);
      if (keys.length) await h.redis.del(...keys);
    };
    const before = (await h.owner.query(`SELECT status FROM tenants WHERE id = $1`, [GLOW])).rows[0].status as string;
    await h.owner.query(`UPDATE tenants SET status = 'read_only' WHERE id = $1`, [GLOW]);
    await mc();
    try {
      expect((await call(h, "POST", "/clients", { token: tok, body: { firstName: "Ro", phone: "+919811100071" } })).status).toBe(402);
    } finally {
      await h.owner.query(`UPDATE tenants SET status = $2 WHERE id = $1`, [GLOW, before]);
      await mc();
    }
    const rows = await platform.auditLog.findMany({ where: { action: "impersonation.request", entityId: sid }, select: { diff: true, impersonatorId: true } });
    expect(rows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ impersonatorId: adminId, diff: expect.objectContaining({ method: "PATCH", route: "/api/v1/business", outcome: 403 }) }),
        expect.objectContaining({ impersonatorId: adminId, diff: expect.objectContaining({ method: "POST", route: "/api/v1/clients", outcome: 402 }) }),
      ]),
    );
    await call(h, "POST", "/impersonation/stop", { token: tok });
  });

  it("expiry: a delayed job at expires_at ends the row (expired), audits it and kills the token", async () => {
    const r = await start();
    const tok = r.body.accessToken as string;
    const sid = r.body.impersonation.sessionId as string;
    const q = new Queue("impersonation-expiry", { connection: connectionFromUrl(h.env.REDIS_URL), prefix: h.env.QUEUE_PREFIX });
    try {
      const job = await q.getJob(sid);
      expect(job?.data).toEqual({ sessionId: sid });
      expect(job!.opts.delay).toBeGreaterThan(14 * 60_000);
      expect(job!.opts.delay).toBeLessThanOrEqual(15 * 60_000);
    } finally {
      await q.close();
    }
    const svc = h.app.get(ImpersonationService);
    expect(await svc.expire(sid, new Date())).toBe(false); // not due yet: nothing happens
    expect(await svc.expire(sid, new Date(Date.parse(r.body.impersonation.expiresAt) + 1000))).toBe(true);
    const row = await platform.impersonationSession.findUniqueOrThrow({ where: { id: sid }, select: { endedAt: true, endReason: true } });
    expect(row.endReason).toBe("expired");
    expect((await call(h, "GET", "/clients", { token: tok })).status).toBe(401);
    expect(await platform.auditLog.count({ where: { action: "admin.impersonation.expired", diff: { path: ["sessionId"], equals: sid } } })).toBe(1);
  });

  it("a job queued during an impersonated request carries the admin, and its audit rows record them", async () => {
    const seen: Array<string | null> = [];
    const log = { error: () => undefined } as unknown as Logger;
    const q = openQueue<{ n: number }>(h.env, `imp-test-${Date.now()}`, async () => {
      seen.push(currentImpersonator());
    }, log);
    try {
      await impersonationScope.run({ impersonatorId: adminId, sessionId: "00000000-0000-4000-8000-000000000001" }, () => q.queue.add("x", { n: 1 }, { jobId: "a" }));
      await q.queue.add("x", { n: 2 }, { jobId: "b" });
      const a = await q.queue.getJob("a");
      expect(a?.data).toEqual({ n: 1, impersonation: { impersonatorId: adminId, sessionId: "00000000-0000-4000-8000-000000000001" } });
      for (let i = 0; i < 100 && seen.length < 2; i++) await new Promise((res) => setTimeout(res, 50));
      expect(seen.sort()).toEqual([adminId, null].sort());
    } finally {
      await q.close();
    }
  });

  it("stop without impersonating is refused", async () => {
    const own = await loginAs(h, DEMO.users.glowOwner, GLOW);
    const r = await call(h, "POST", "/impersonation/stop", { token: own });
    expect([r.status, r.body.error.code]).toEqual([409, "NOT_IMPERSONATING"]);
  });
});
