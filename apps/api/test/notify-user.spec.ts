// Phase 14 notifier (PLAN.md §2K "Notifications bell (in-app) + web push"): one bell row per ACTIVE member of the
// salon, written in the caller's transaction; only after it commits does each person's own room hear
// `notifications.changed` and the push queue get one push.send. A rollback leaves nothing. Marking all read is per salon
// (someone in two salons keeps the other salon's unread).
import { DEMO, withTenant } from "@salon/db";
import { io, type Socket } from "socket.io-client";
import { NotifyUserService } from "../src/modules/notify-user/notify-user.service";
import { salonIn } from "./booking-fixtures";
import { call, type Harness, joinAs, listen, loginAs, openHarness, register, setDemoPasswords, uniqueEmail } from "./support";

let h: Harness;
let base = "";
let notifier: NotifyUserService;
const sockets: Socket[] = [];
beforeAll(async () => {
  h = await openHarness();
  base = await listen(h);
  notifier = h.app.get(NotifyUserService);
  await notifier.ready;
});
afterAll(async () => {
  for (const s of sockets) s.disconnect();
  await h.close();
});

const q = async (sql: string, args: unknown[] = []) => (await h.owner.query(sql, args)).rows;
const userIdOf = async (email: string) => (await q("SELECT id FROM users WHERE email = $1", [email]))[0].id as string;
const bell = async (token: string) => (await call(h, "GET", "/notifications", { token })).body as { unread: number; data: Array<{ id: string; type: string; title: string; body: string | null; link: string | null; read: boolean }> };

function connect(token: string): Socket {
  const s = io(base, { path: "/socket.io", transports: ["websocket"], auth: { token }, reconnection: false, forceNew: true });
  sockets.push(s);
  return s;
}
const ready = (s: Socket) => new Promise<void>((res, rej) => {
  const t = setTimeout(() => rej(new Error("no ready")), 3000);
  s.once("ready", () => (clearTimeout(t), res()));
});
async function until<T>(f: () => Promise<T>, ok: (v: T) => boolean, ms = 3000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await f();
    if (ok(v) || Date.now() > end) return v;
    await new Promise((r) => setTimeout(r, 30));
  }
}
const pushJobs = async () => (await notifier.pushQueue!.getJobs(["waiting", "delayed", "prioritized"])).map((j) => j.data);

describe("NotifyUserService.notify", () => {
  it("writes one row per active member only; after commit each one's room hears it and one push.send is queued", async () => {
    const o = await register(h);
    const tenantId = o.body.tenant.id as string;
    const ownerId = await userIdOf(o.email);
    const manager = await joinAs(h, o.token, "manager");
    const off = await joinAs(h, o.token, "staff");
    const other = await register(h);
    const managerId = await userIdOf(manager.email);
    const offId = await userIdOf(off.email);
    const offMembership = (await q("SELECT id FROM memberships WHERE user_id = $1", [offId]))[0].id;
    expect((await call(h, "PATCH", `/members/${offMembership}`, { token: o.token, body: { status: "disabled" } })).status).toBe(200);

    const [so, sm, sx] = [connect(o.token), connect(manager.token), connect(other.token)];
    await Promise.all([ready(so), ready(sm), ready(sx)]);
    const heard: Record<string, unknown[]> = { o: [], m: [], x: [] };
    so.on("notifications.changed", (p) => heard.o!.push(p));
    sm.on("notifications.changed", (p) => heard.m!.push(p));
    sx.on("notifications.changed", (p) => heard.x!.push(p));

    const otherId = await userIdOf(other.email);
    const out = await withTenant(h.prisma, tenantId, (tx) =>
      notifier.notify(tx, {
        tenantId,
        userIds: [ownerId, managerId, managerId, offId, otherId, "00000000-0000-4000-8000-000000000000"],
        type: "test_kind",
        title: "Something happened",
        body: "Details",
        link: "https://evil.example/phish",
      }),
    );
    expect(out.userIds.sort()).toEqual([ownerId, managerId].sort());
    expect(await q("SELECT user_id, type, title, body, link FROM in_app_notifications WHERE tenant_id = $1 AND type = 'test_kind' ORDER BY user_id", [tenantId])).toEqual(
      [ownerId, managerId].sort().map((u) => ({ user_id: u, type: "test_kind", title: "Something happened", body: "Details", link: null })),
    );
    await until(async () => heard.o!.length + heard.m!.length, (n) => n >= 2);
    expect(heard.o).toEqual([{ type: "test_kind" }]);
    expect(heard.m).toEqual([{ type: "test_kind" }]);
    expect(heard.x).toEqual([]);
    const jobs = await until(pushJobs, (j) => j.some((d) => d.kind === "send" && d.tenantId === tenantId));
    const mine = jobs.filter((d) => d.kind === "send" && d.tenantId === tenantId);
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({ kind: "send", type: "test_kind", link: null });
    expect((mine[0] as { userIds: string[] }).userIds.sort()).toEqual([ownerId, managerId].sort());
    // The bell shows it.
    expect((await bell(manager.token)).data[0]).toMatchObject({ type: "test_kind", title: "Something happened", read: false });
  });

  it("a rolled-back transaction leaves no row, no event and no push", async () => {
    const o = await register(h);
    const tenantId = o.body.tenant.id as string;
    const ownerId = await userIdOf(o.email);
    const s = connect(o.token);
    await ready(s);
    const heard: unknown[] = [];
    s.on("notifications.changed", (p) => heard.push(p));
    await expect(
      withTenant(h.prisma, tenantId, async (tx) => {
        await notifier.notify(tx, { tenantId, userIds: [ownerId], type: "rolled_back", title: "Never" });
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    await new Promise((r) => setTimeout(r, 500));
    expect(await q("SELECT 1 FROM in_app_notifications WHERE tenant_id = $1", [tenantId])).toEqual([]);
    expect(heard).toEqual([]);
    expect((await pushJobs()).filter((d) => d.kind === "send" && d.tenantId === tenantId)).toEqual([]);
  });

  it("nobody to tell: nothing written", async () => {
    const o = await register(h);
    const tenantId = o.body.tenant.id as string;
    const out = await withTenant(h.prisma, tenantId, (tx) => notifier.notify(tx, { tenantId, userIds: [], type: "x", title: "x" }));
    expect(out.userIds).toEqual([]);
  });

  it("long text is cut, not refused; in-app links are kept", async () => {
    const o = await register(h);
    const tenantId = o.body.tenant.id as string;
    const ownerId = await userIdOf(o.email);
    await withTenant(h.prisma, tenantId, (tx) => notifier.notify(tx, { tenantId, userIds: [ownerId], type: "long", title: "t".repeat(500), body: "b".repeat(5000), link: "/tasks/1" }));
    const [n] = await q("SELECT length(title) AS t, length(body) AS b, link FROM in_app_notifications WHERE tenant_id = $1", [tenantId]);
    expect(n).toEqual({ t: 200, b: 1000, link: "/tasks/1" });
  });
});

describe("the bell routes", () => {
  it("someone in two salons: each salon's bell is its own, and 'mark all read' only reads this salon's", async () => {
    await setDemoPasswords(h);
    const multi = await userIdOf(DEMO.users.multi);
    for (const t of [DEMO.glow.id, DEMO.urban.id])
      await withTenant(h.prisma, t, (tx) => notifier.notify(tx, { tenantId: t, userIds: [multi], type: "two_salons", title: `In ${t}` }));
    const inGlow = await loginAs(h, DEMO.users.multi, DEMO.glow.id);
    const inUrban = await loginAs(h, DEMO.users.multi, DEMO.urban.id);
    const g = (await bell(inGlow)).data.filter((n) => n.type === "two_salons");
    expect(g.map((n) => n.title)).toEqual([`In ${DEMO.glow.id}`]);
    // Read-all in Glow; Urban's stays unread. Ids of the other salon are ignored.
    const u = (await bell(inUrban)).data.filter((n) => n.type === "two_salons");
    expect((await call(h, "POST", "/notifications/read", { token: inGlow, body: { ids: [u[0]!.id] } })).status).toBe(204);
    expect((await bell(inUrban)).data.find((n) => n.id === u[0]!.id)!.read).toBe(false);
    expect((await call(h, "POST", "/notifications/read", { token: inGlow, body: {} })).status).toBe(204);
    expect((await bell(inGlow)).data.filter((n) => n.type === "two_salons").every((n) => n.read)).toBe(true);
    expect((await bell(inUrban)).data.find((n) => n.id === u[0]!.id)!.read).toBe(false);
    expect((await call(h, "POST", "/notifications/read", { token: inUrban, body: { ids: ["nope"] } })).status).toBe(400);
  });
});

/* ---------------- Phase 14 code review fixes ---------------- */

describe("review fixes", () => {
  it("#3 links with a backslash, control characters or not starting with a single '/' are dropped", async () => {
    const o = await register(h);
    const tenantId = o.body.tenant.id as string;
    const ownerId = await userIdOf(o.email);
    const bad = ["/\\evil.test", "/\\/evil.test", "/\t/evil.test", "/x\n", "/x\u007f", "//evil.test", "https://evil.test", "evil", " /x"];
    for (const link of bad) await withTenant(h.prisma, tenantId, (tx) => notifier.notify(tx, { tenantId, userIds: [ownerId], type: "link_test", title: JSON.stringify(link), link }));
    await withTenant(h.prisma, tenantId, (tx) => notifier.notify(tx, { tenantId, userIds: [ownerId], type: "link_test", title: "ok", link: "/inventory/1?x=a%5Cb" }));
    const links = await q("SELECT title, link FROM in_app_notifications WHERE tenant_id = $1 AND type = 'link_test'", [tenantId]);
    expect(links.filter((r) => r.link !== null)).toEqual([{ title: "ok", link: "/inventory/1?x=a%5Cb" }]);
  });

  it("#5 a low-stock run that takes two products low: a bell row per product, but one push per person ('2 items')", async () => {
    const email = uniqueEmail("owner");
    const s = await salonIn(h, { timezone: "America/Toronto", email });
    const ownerId = await userIdOf(email);
    for (const [name, threshold] of [["Argan oil", 3], ["Shampoo", 2]] as const)
      await call(h, "POST", "/inventory/products", { token: s.token, body: { name, sellPrice: "20", lowStockThreshold: threshold, openingStock: "10" } });
    const take = (await call(h, "POST", "/inventory/stocktakes", { token: s.token, body: {} })).body as { id: string; items: { id: string }[] };
    await call(h, "PATCH", `/inventory/stocktakes/${take.id}`, { token: s.token, body: { items: take.items.map((i) => ({ itemId: i.id, counted: "1" })) } });
    await call(h, "POST", `/inventory/stocktakes/${take.id}/complete`, { token: s.token });
    const rows = await until(
      () => q("SELECT count(*)::int AS n FROM in_app_notifications WHERE tenant_id = $1 AND type = 'low_stock'", [s.tenantId]),
      (r) => r[0].n >= 2,
      8000,
    );
    expect(rows).toEqual([{ n: 2 }]);
    const sends = await until(
      async () => (await pushJobs()).filter((j) => j.kind === "send" && j.tenantId === s.tenantId),
      (j) => j.length >= 1,
    );
    await new Promise((r) => setTimeout(r, 300));
    const all = (await pushJobs()).filter((j) => j.kind === "send" && j.tenantId === s.tenantId);
    expect(sends.length).toBeGreaterThanOrEqual(1);
    expect(all).toEqual([{ kind: "send", tenantId: s.tenantId, userIds: [ownerId], type: "low_stock", link: "/inventory", lowStockCount: 2 }]);
  });

  it("#5 push: false writes the bell (and tells the room) without queueing a push", async () => {
    const o = await register(h);
    const tenantId = o.body.tenant.id as string;
    const ownerId = await userIdOf(o.email);
    const so = connect(o.token);
    await ready(so);
    const heard: unknown[] = [];
    so.on("notifications.changed", (p) => heard.push(p));
    await withTenant(h.prisma, tenantId, (tx) => notifier.notify(tx, { tenantId, userIds: [ownerId], type: "quiet", title: "Quiet", push: false }));
    await until(async () => heard.length, (n) => n >= 1);
    await new Promise((r) => setTimeout(r, 300));
    expect(heard).toEqual([{ type: "quiet" }]);
    expect((await pushJobs()).filter((j) => j.kind === "send" && j.tenantId === tenantId)).toEqual([]);
  });

  it("#13 a Redis failure while claiming a notice is logged as a warning and the notice still goes out", async () => {
    const o = await register(h);
    const tenantId = o.body.tenant.id as string;
    const ownerId = await userIdOf(o.email);
    const redis = (notifier as unknown as { redis: { set: (...a: unknown[]) => Promise<unknown> } }).redis;
    const log = (notifier as unknown as { log: { warn: (m: string) => void } }).log;
    const set = jest.spyOn(redis, "set").mockRejectedValueOnce(new Error("redis down"));
    const warn = jest.spyOn(log, "warn").mockImplementation(() => undefined);
    try {
      await withTenant(h.prisma, tenantId, (tx) => notifier.notify(tx, { tenantId, userIds: [ownerId], type: "redis_down", title: "x" }));
      const jobs = await until(async () => (await pushJobs()).filter((j) => j.kind === "send" && j.tenantId === tenantId), (j) => j.length >= 1);
      expect(jobs).toHaveLength(1);
      expect(warn.mock.calls.some(([m]) => /Redis claim failed/.test(String(m)))).toBe(true);
    } finally {
      set.mockRestore();
      warn.mockRestore();
    }
  });
});
