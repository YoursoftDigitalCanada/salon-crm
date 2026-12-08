// Phase 16 (Dev B): global announcements (PLAN.md §2A "global announcements"). The platform schedules them and
// ends them; every signed-in user sees the live ones until they close their own banner; the text is plain and
// answered exactly as typed (the dashboard renders it as text, never HTML).
import { createPrisma, type PrismaClient } from "@salon/db";
import { call, DEMO, type Harness, loginAs, openHarness, register, setDemoPasswords } from "./support";

let h: Harness;
let platform: PrismaClient;
let admin: string;
let adminId: string;
let owner: string;
let other: string;

const iso = (ms: number) => new Date(Date.now() + ms).toISOString();
const MIN = 60_000;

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
  owner = await loginAs(h, DEMO.users.glowOwner, DEMO.glow.id);
  other = (await register(h)).token;
});
afterAll(async () => {
  await platform?.$disconnect();
  await h?.close();
});

const mine = async (token: string) => (await call(h, "GET", "/announcements", { token })).body.data.map((a: { title: string }) => a.title) as string[];

describe("announcements", () => {
  it("schedule, go live, expire: users see only what is live now", async () => {
    const tag = `A${Date.now().toString(36)}`;
    const live = await call(h, "POST", "/admin/announcements", { token: admin, body: { title: `${tag} live`, body: "Now", startsAt: iso(-MIN), endsAt: iso(60 * MIN) } });
    expect(live.status).toBe(201);
    expect(live.body).toMatchObject({ title: `${tag} live`, state: "live" });
    const later = await call(h, "POST", "/admin/announcements", { token: admin, body: { title: `${tag} later`, body: "Soon", startsAt: iso(60 * MIN), endsAt: null } });
    expect(later.body.state).toBe("scheduled");
    const past = await call(h, "POST", "/admin/announcements", { token: admin, body: { title: `${tag} past`, body: "Gone", startsAt: iso(-120 * MIN), endsAt: iso(-60 * MIN) } });
    expect(past.body.state).toBe("ended");
    const open = await call(h, "POST", "/admin/announcements", { token: admin, body: { title: `${tag} open`, body: "No end", startsAt: iso(-MIN) } });
    expect(open.body.endsAt).toBeNull();

    for (const t of [owner, other, admin]) {
      const seen = (await mine(t)).filter((x) => x.startsWith(tag));
      expect(seen.sort()).toEqual([`${tag} live`, `${tag} open`].sort());
    }
    // Ending one now takes it off at once; starting the scheduled one now shows it.
    expect((await call(h, "PATCH", `/admin/announcements/${live.body.id}`, { token: admin, body: { endsAt: iso(-1000), startsAt: iso(-2 * MIN) } })).body.state).toBe("ended");
    expect((await call(h, "PATCH", `/admin/announcements/${later.body.id}`, { token: admin, body: { startsAt: iso(-1000) } })).body.state).toBe("live");
    expect((await mine(owner)).filter((x) => x.startsWith(tag)).sort()).toEqual([`${tag} later`, `${tag} open`].sort());

    const list = await call(h, "GET", "/admin/announcements", { token: admin });
    const states = Object.fromEntries(list.body.data.filter((a: { title: string }) => a.title.startsWith(tag)).map((a: { title: string; state: string }) => [a.title, a.state]));
    expect(states).toEqual({ [`${tag} live`]: "ended", [`${tag} later`]: "live", [`${tag} past`]: "ended", [`${tag} open`]: "live" });
  });

  it("dismissal is per user: closed for one, still there for others", async () => {
    const tag = `D${Date.now().toString(36)}`;
    const a = await call(h, "POST", "/admin/announcements", { token: admin, body: { title: `${tag}`, body: "Read me", startsAt: iso(-MIN) } });
    expect(await mine(owner)).toContain(tag);
    expect((await call(h, "POST", `/announcements/${a.body.id}/dismiss`, { token: owner })).status).toBe(204);
    expect((await call(h, "POST", `/announcements/${a.body.id}/dismiss`, { token: owner })).status).toBe(204);
    expect(await mine(owner)).not.toContain(tag);
    expect(await mine(other)).toContain(tag);
    expect((await call(h, "GET", "/admin/announcements", { token: admin })).body.data.find((x: { id: string }) => x.id === a.body.id).dismissals).toBe(1);
    expect((await call(h, "POST", "/announcements/00000000-0000-4000-8000-000000000000/dismiss", { token: owner })).status).toBe(404);
    expect((await call(h, "GET", "/announcements")).status).toBe(401);
  });

  it("HTML is kept as typed text: stored and answered verbatim, never interpreted", async () => {
    const html = `<img src=x onerror="alert(1)"><script>alert('x')</script> & <b>bold</b>`;
    const a = await call(h, "POST", "/admin/announcements", { token: admin, body: { title: "<b>Hi</b>", body: html, startsAt: iso(-MIN) } });
    expect(a.status).toBe(201);
    const seen = (await call(h, "GET", "/announcements", { token: owner })).body.data.find((x: { id: string }) => x.id === a.body.id);
    expect(seen).toMatchObject({ title: "<b>Hi</b>", body: html });
    const row = await platform.announcement.findUniqueOrThrow({ where: { id: a.body.id } });
    expect(row.body).toBe(html);
    await call(h, "DELETE", `/admin/announcements/${a.body.id}`, { token: admin });
  });

  it("validation: title and body required, end after start, sizes", async () => {
    const bad = [
      { title: "", body: "x", startsAt: iso(0) },
      { title: "x", body: "", startsAt: iso(0) },
      { title: "x", body: "y", startsAt: iso(0), endsAt: iso(-MIN) },
      { title: "x".repeat(121), body: "y", startsAt: iso(0) },
      { title: "x", body: "y".repeat(2001), startsAt: iso(0) },
      { title: "x", body: "y", startsAt: "tomorrow" },
    ];
    for (const body of bad) expect((await call(h, "POST", "/admin/announcements", { token: admin, body })).status).toBe(400);
    const a = await call(h, "POST", "/admin/announcements", { token: admin, body: { title: "v", body: "w", startsAt: iso(0), endsAt: iso(MIN) } });
    // A change that would end it before it starts (against the stored start) is refused too.
    expect((await call(h, "PATCH", `/admin/announcements/${a.body.id}`, { token: admin, body: { endsAt: iso(-10 * MIN) } })).status).toBe(400);
    expect((await call(h, "PATCH", `/admin/announcements/${a.body.id}`, { token: admin, body: {} })).status).toBe(400);
    expect((await call(h, "PATCH", "/admin/announcements/00000000-0000-4000-8000-000000000000", { token: admin, body: { title: "z" } })).status).toBe(404);
  });

  it("create, change and delete are audited with before and after; non-admins can't touch them", async () => {
    const a = await call(h, "POST", "/admin/announcements", { token: admin, body: { title: "Audit me", body: "One", startsAt: iso(-MIN) } });
    await call(h, "PATCH", `/admin/announcements/${a.body.id}`, { token: admin, body: { body: "Two" } });
    expect((await call(h, "PATCH", `/admin/announcements/${a.body.id}`, { token: owner, body: { body: "Three" } })).status).toBe(404);
    expect((await call(h, "DELETE", `/admin/announcements/${a.body.id}`, { token: owner })).status).toBe(404);
    expect((await call(h, "DELETE", `/admin/announcements/${a.body.id}`, { token: admin })).status).toBe(204);
    const rows = await platform.auditLog.findMany({ where: { entity: "announcement", entityId: a.body.id }, orderBy: { createdAt: "asc" } });
    expect(rows.map((r) => [r.action, r.userId, r.tenantId])).toEqual([
      ["admin.announcement.created", adminId, null],
      ["admin.announcement.updated", adminId, null],
      ["admin.announcement.deleted", adminId, null],
    ]);
    expect(rows[1]!.diff).toMatchObject({ before: { body: "One" }, after: { body: "Two" } });
    expect(rows[2]!.diff).toMatchObject({ before: { body: "Two" }, after: null });
    expect(await mine(owner)).not.toContain("Audit me");
  });
});
