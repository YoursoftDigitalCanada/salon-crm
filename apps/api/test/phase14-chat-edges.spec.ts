// QA edge cases for Phase 14 (Dev B): team chat, the notifier and the web push routes. Cross-salon ids on every chat
// route, membership changes (disabled, removed, re-enabled), DMs, message limits, paging ties, unread, the role table and
// chat.use overrides, the 5-minute chat throttle at its boundary, a rolled-back chat post, what a push.send carries, and
// the push subscribe/unsubscribe body rules.
import { createECDH, randomBytes } from "node:crypto";
import { withTenant } from "@salon/db";
import { io, type Socket } from "socket.io-client";
import { NotifyUserService } from "../src/modules/notify-user/notify-user.service";
import { expectIsolated, type Probe } from "./isolation";
import { call, type Harness, joinAs, listen, openHarness, register } from "./support";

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
const membershipOf = async (email: string) => (await q("SELECT m.id FROM memberships m JOIN users u ON u.id = m.user_id WHERE u.email = $1", [email]))[0].id as string;

interface Person {
  token: string;
  email: string;
  id: string;
}
async function salon() {
  const o = await register(h);
  const owner: Person = { token: o.token, email: o.email, id: await userIdOf(o.email) };
  const join = async (role: string): Promise<Person> => {
    const m = await joinAs(h, owner.token, role);
    return { token: m.token, email: m.email, id: await userIdOf(m.email) };
  };
  return { owner, tenantId: o.body.tenant.id as string, join };
}
type Salon = Awaited<ReturnType<typeof salon>>;

interface ChannelView {
  id: string;
  kind: string;
  name: string;
  unread: number;
  members: Array<{ userId: string }>;
  lastMessage: { id: string; body: string } | null;
}
const channels = async (p: Person) => {
  const r = await call(h, "GET", "/chat/channels", { token: p.token });
  expect(r.status).toBe(200);
  return r.body.data as ChannelView[];
};
const general = async (p: Person) => (await channels(p)).find((c) => c.kind === "general")!;
const dm = (p: Person, userId: string) => call(h, "POST", "/chat/channels", { token: p.token, body: { kind: "dm", userId } });
const named = (p: Person, name: string, memberIds: string[]) => call(h, "POST", "/chat/channels", { token: p.token, body: { kind: "channel", name, memberIds } });
const post = (p: Person, ch: string, body: string, mentions: string[] = []) => call(h, "POST", `/chat/channels/${ch}/messages`, { token: p.token, body: { body, mentions } });
const page = (p: Person, ch: string, qs = "") => call(h, "GET", `/chat/channels/${ch}/messages${qs}`, { token: p.token });
const setStatus = async (s: Salon, who: Person, status: "active" | "disabled") =>
  expect((await call(h, "PATCH", `/members/${await membershipOf(who.email)}`, { token: s.owner.token, body: { status } })).status).toBe(200);
const chatNotes = async (userId: string, tenantId: string) =>
  (await q("SELECT title, body, link FROM in_app_notifications WHERE user_id = $1 AND tenant_id = $2 AND type = 'chat_message' ORDER BY created_at", [userId, tenantId])) as Array<{ title: string; body: string; link: string }>;
const pushJobs = async () => (await notifier.pushQueue!.getJobs(["waiting", "delayed", "prioritized", "active", "completed", "failed"])).map((j) => j.data);

function connect(token: string): Socket {
  const s = io(base, { path: "/socket.io", transports: ["websocket"], auth: { token }, reconnection: false, forceNew: true });
  sockets.push(s);
  return s;
}
const ready = (s: Socket) =>
  new Promise<void>((res, rej) => {
    const t = setTimeout(() => rej(new Error("no ready")), 3000);
    s.once("ready", () => (clearTimeout(t), res()));
  });
function hear(s: Socket, event: string) {
  const got: Array<Record<string, unknown>> = [];
  s.on(event, (p: Record<string, unknown>) => got.push(p));
  return got;
}
const settle = (ms = 400) => new Promise((r) => setTimeout(r, ms));
async function until<T>(f: () => Promise<T>, ok: (v: T) => boolean, ms = 3000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await f();
    if (ok(v) || Date.now() > end) return v;
    await new Promise((r) => setTimeout(r, 30));
  }
}

/* ------------------------------------------------------------------ cross-salon */

describe("cross-salon ids", () => {
  it("a named channel of salon A is 404 on every chat route for salon B's owner and staff, and nothing changes", async () => {
    const a = await salon();
    const b = await salon();
    const desk = await a.join("receptionist");
    const bStaff = await b.join("staff");
    const ch = (await named(a.owner, "Colour team", [desk.id])).body.id as string;
    const msg = (await post(desk, ch, "Toner order is in")).body.id as string;
    const cursor = (await page(a.owner, ch, "?limit=1")).body.next as string | null;
    const probes: Probe[] = [
      { method: "GET", url: `/chat/channels/${ch}/messages` },
      { method: "GET", url: `/chat/channels/${ch}/messages?limit=1&cursor=${encodeURIComponent(cursor ?? "")}` },
      { method: "POST", url: `/chat/channels/${ch}/messages`, body: { body: "posted from salon B", mentions: [a.owner.id] } },
      { method: "PATCH", url: `/chat/channels/${ch}/messages/${msg}`, body: { body: "hijacked" } },
      { method: "DELETE", url: `/chat/channels/${ch}/messages/${msg}` },
      { method: "POST", url: `/chat/channels/${ch}/read` },
      { method: "POST", url: `/chat/channels/${ch}/members`, body: { userIds: [b.owner.id] } },
      { method: "DELETE", url: `/chat/channels/${ch}/members/${desk.id}` },
      { method: "DELETE", url: `/chat/channels/${ch}/members/${b.owner.id}` },
    ];
    await expectIsolated(h, b.owner.token, probes);
    await expectIsolated(h, bStaff.token, probes);
    expect(await q("SELECT body, deleted_at FROM chat_messages WHERE channel_id = $1", [ch])).toEqual([{ body: "Toner order is in", deleted_at: null }]);
    expect((await q("SELECT user_id FROM chat_members WHERE channel_id = $1", [ch])).map((r) => r.user_id).sort()).toEqual([a.owner.id, desk.id].sort());
    expect(await chatNotes(a.owner.id, a.tenantId)).toEqual([]);
  });

  it("a message id from another channel: as a paging cursor it only pages this channel; in edit/delete it is 404", async () => {
    const a = await salon();
    const b = await salon();
    const desk = await a.join("receptionist");
    const gA = (await general(a.owner)).id;
    const d = (await dm(a.owner, desk.id)).body.id as string;
    for (let i = 0; i < 3; i++) await post(a.owner, gA, `general ${i}`);
    const secret = (await post(a.owner, d, "private DM text")).body;
    const foreign = (await post(b.owner, (await general(b.owner)).id, "salon B text")).body;
    for (const m of [secret, foreign]) {
      // A cursor built from that message's own (time, id).
      const cursor = Buffer.from(JSON.stringify([new Date(Date.parse(m.at) + 60_000).toISOString(), m.id])).toString("base64url");
      const r = await page(a.owner, gA, `?limit=100&cursor=${cursor}`);
      expect(r.status).toBe(200);
      const got = r.body.data as Array<{ channelId: string; body: string }>;
      expect(got.every((x) => x.channelId === gA)).toBe(true);
      expect(got.map((x) => x.body)).not.toContain(m.body);
      expect((await call(h, "PATCH", `/chat/channels/${gA}/messages/${m.id}`, { token: a.owner.token, body: { body: "x" } })).status).toBe(404);
      expect((await call(h, "DELETE", `/chat/channels/${gA}/messages/${m.id}`, { token: a.owner.token })).status).toBe(404);
    }
    expect(await q("SELECT body, deleted_at FROM chat_messages WHERE id = ANY($1::uuid[]) ORDER BY body", [[secret.id, foreign.id]])).toEqual([
      { body: "private DM text", deleted_at: null },
      { body: "salon B text", deleted_at: null },
    ]);
  });

  it("notification ids of another salon or another person can't be marked read", async () => {
    const a = await salon();
    const b = await salon();
    const desk = await a.join("receptionist");
    await withTenant(h.prisma, a.tenantId, (tx) => notifier.notify(tx, { tenantId: a.tenantId, userIds: [a.owner.id], type: "qa_note", title: "For the owner" }));
    const [n] = await q("SELECT id FROM in_app_notifications WHERE tenant_id = $1 AND type = 'qa_note'", [a.tenantId]);
    for (const p of [b.owner, desk]) {
      expect((await call(h, "POST", "/notifications/read", { token: p.token, body: { ids: [n.id] } })).status).toBe(204);
      expect((await call(h, "POST", "/notifications/read", { token: p.token, body: {} })).status).toBe(204);
    }
    expect(await q("SELECT read_at FROM in_app_notifications WHERE id = $1", [n.id])).toEqual([{ read_at: null }]);
    const mine = await call(h, "GET", "/notifications", { token: a.owner.token });
    expect(mine.body.unread).toBe(1);
  });
});

/* ------------------------------------------------------------------ membership */

describe("membership", () => {
  it("a third person in the salon gets 404 for a DM between two others", async () => {
    const s = await salon();
    const desk = await s.join("receptionist");
    const staff = await s.join("staff");
    const d = (await dm(s.owner, desk.id)).body.id as string;
    const m = (await post(desk, d, "between us")).body.id as string;
    await expectIsolated(h, staff.token, [
      { method: "GET", url: `/chat/channels/${d}/messages` },
      { method: "POST", url: `/chat/channels/${d}/messages`, body: { body: "eavesdrop" } },
      { method: "PATCH", url: `/chat/channels/${d}/messages/${m}`, body: { body: "x" } },
      { method: "DELETE", url: `/chat/channels/${d}/messages/${m}` },
      { method: "POST", url: `/chat/channels/${d}/read` },
      { method: "POST", url: `/chat/channels/${d}/members`, body: { userIds: [staff.id] } },
    ]);
    expect((await channels(staff)).map((c) => c.id)).not.toContain(d);
  });

  it("a disabled member loses chat, hears nothing, isn't told; re-enabled they're back in General with history", async () => {
    const s = await salon();
    const desk = await s.join("receptionist");
    const g = (await general(s.owner)).id;
    const d = (await dm(s.owner, desk.id)).body.id as string;
    await post(desk, d, "before I left");
    const sock = connect(desk.token);
    await ready(sock);
    const heard = [...["chat.message", "chat.changed", "notifications.changed"].map((e) => hear(sock, e))];
    await setStatus(s, desk, "disabled");

    const r = await call(h, "GET", "/chat/channels", { token: desk.token });
    expect([401, 403]).toContain(r.status);
    expect((await page(desk, g)).status).not.toBe(200);
    expect([401, 403, 404]).toContain((await post(desk, g, "still here?")).status);

    await post(s.owner, g, "while you were out", [desk.id]);
    await post(s.owner, d, "DM while you were out");
    await settle();
    expect(heard.flat()).toEqual([]);
    expect(await chatNotes(desk.id, s.tenantId)).toEqual([]);
    expect((await general(s.owner)).members.map((m) => m.userId)).toEqual([s.owner.id]);
    // A DM can't be (re)opened with them; they can't be put in a channel.
    expect((await dm(s.owner, desk.id)).status).toBe(404);
    expect((await named(s.owner, "Ops", [desk.id])).status).toBe(400);

    await setStatus(s, desk, "active");
    const back = await channels(desk);
    expect(back.find((c) => c.kind === "general")?.id).toBe(g);
    expect(back.map((c) => c.id)).toContain(d);
    expect((await page(desk, d)).body.data.map((m: { body: string }) => m.body)).toEqual(["DM while you were out", "before I left"]);
    expect((await general(s.owner)).members.map((m) => m.userId).sort()).toEqual([s.owner.id, desk.id].sort());
  });

  it("a member removed from the salon hears nothing more and can't be DMed or added", async () => {
    const s = await salon();
    const desk = await s.join("receptionist");
    const g = (await general(s.owner)).id;
    const ch = (await named(s.owner, "Ops", [desk.id])).body.id as string;
    const sock = connect(desk.token);
    await ready(sock);
    const heard = hear(sock, "chat.message");
    await post(s.owner, g, "hello");
    await until(async () => heard.length, (n) => n >= 1);
    expect(heard).toHaveLength(1);
    expect((await call(h, "DELETE", `/members/${await membershipOf(desk.email)}`, { token: s.owner.token })).status).toBe(204);
    await post(s.owner, g, "after removal", [desk.id]);
    await post(s.owner, ch, "in ops after removal", [desk.id]);
    await settle();
    expect(heard).toHaveLength(1);
    expect(await chatNotes(desk.id, s.tenantId)).toEqual([]);
    expect([401, 403]).toContain((await call(h, "GET", "/chat/channels", { token: desk.token })).status);
    expect((await dm(s.owner, desk.id)).status).toBe(404);
    expect((await call(h, "POST", `/chat/channels/${ch}/members`, { token: s.owner.token, body: { userIds: [desk.id] } })).status).toBe(400);
    expect((await general(s.owner)).members.map((m) => m.userId)).toEqual([s.owner.id]);
  });

  it("adding people: disabled, other-salon or unknown ids are refused (400) and nobody is added; duplicates are fine", async () => {
    const s = await salon();
    const other = await salon();
    const desk = await s.join("receptionist");
    const staff = await s.join("staff");
    const off = await s.join("staff");
    await setStatus(s, off, "disabled");
    const ch = (await named(s.owner, "Floor", [])).body.id as string;
    for (const bad of [[off.id], [other.owner.id], ["00000000-0000-4000-8000-000000000000"], [desk.id, other.owner.id]]) {
      expect([bad, (await call(h, "POST", `/chat/channels/${ch}/members`, { token: s.owner.token, body: { userIds: bad } })).status]).toEqual([bad, 400]);
      expect([bad, (await named(s.owner, "X", bad)).status]).toEqual([bad, 400]);
    }
    expect((await q("SELECT user_id FROM chat_members WHERE channel_id = $1", [ch])).map((r) => r.user_id)).toEqual([s.owner.id]);
    expect((await call(h, "POST", `/chat/channels/${ch}/members`, { token: s.owner.token, body: { userIds: [desk.id, desk.id, staff.id] } })).status).toBe(200);
    expect((await call(h, "POST", `/chat/channels/${ch}/members`, { token: desk.token, body: { userIds: [staff.id] } })).status).toBe(200);
    expect(await q("SELECT count(*)::int AS n FROM chat_members WHERE channel_id = $1", [ch])).toEqual([{ n: 3 }]);
    expect((await call(h, "POST", `/chat/channels/${ch}/members`, { token: s.owner.token, body: { userIds: [] } })).status).toBe(400);
    // Someone not in the channel can't be taken out (404).
    expect((await call(h, "DELETE", `/chat/channels/${ch}/members/${off.id}`, { token: s.owner.token })).status).toBe(404);
  });
});

/* ------------------------------------------------------------------ DMs */

describe("DMs", () => {
  it("either order: one DM, keyed by the sorted pair", async () => {
    const s = await salon();
    const desk = await s.join("receptionist");
    const a = await dm(desk, s.owner.id);
    const b = await dm(s.owner, desk.id);
    expect(a.status).toBe(201);
    expect(b.status).toBe(200);
    expect(b.body.id).toBe(a.body.id);
    expect(await q("SELECT key FROM chat_channels WHERE tenant_id = $1 AND kind = 'dm'", [s.tenantId])).toEqual([{ key: `dm:${[s.owner.id, desk.id].sort().join(":")}` }]);
  });

  it("an upper-case uuid (valid for the schema) is the same person: same DM, and yourself is still 400", async () => {
    const s = await salon();
    const desk = await s.join("receptionist");
    const a = await dm(desk, s.owner.id);
    const b = await dm(s.owner, desk.id.toUpperCase());
    const self = await dm(s.owner, s.owner.id.toUpperCase());
    expect({ upper: b.status, sameId: b.body?.id === a.body.id, self: self.status }).toEqual({ upper: 200, sameId: true, self: 400 });
  });

  it("concurrent opens from both sides, many times over, never make two DMs or a 500", async () => {
    const s = await salon();
    const desk = await s.join("receptionist");
    const staff = await s.join("staff");
    const all = await Promise.all([
      ...Array.from({ length: 6 }, (_, i) => (i % 2 ? dm(s.owner, desk.id) : dm(desk, s.owner.id))),
      ...Array.from({ length: 6 }, (_, i) => (i % 2 ? dm(staff, desk.id) : dm(desk, staff.id))),
    ]);
    expect(all.map((r) => r.status).filter((c) => c !== 200 && c !== 201)).toEqual([]);
    expect(await q("SELECT count(*)::int AS n FROM chat_channels WHERE tenant_id = $1 AND kind = 'dm'", [s.tenantId])).toEqual([{ n: 2 }]);
  });

  it("with yourself is 400; with a disabled member is 404 even if the DM exists; posting there tells nobody", async () => {
    const s = await salon();
    const desk = await s.join("receptionist");
    expect((await dm(s.owner, s.owner.id)).status).toBe(400);
    const d = (await dm(s.owner, desk.id)).body.id as string;
    await setStatus(s, desk, "disabled");
    expect((await dm(s.owner, desk.id)).status).toBe(404);
    expect((await post(s.owner, d, "are you there?")).status).toBe(201);
    expect(await chatNotes(desk.id, s.tenantId)).toEqual([]);
    expect(await q("SELECT notified_at FROM chat_members WHERE channel_id = $1 AND user_id = $2", [d, desk.id])).toEqual([{ notified_at: null }]);
  });
});

/* ------------------------------------------------------------------ messages */

describe("messages", () => {
  it("text limits: empty, whitespace only, 4000 (after trimming) and 4001, for posting and editing", async () => {
    const s = await salon();
    const g = (await general(s.owner)).id;
    const max = "x".repeat(4000);
    for (const bad of ["", " ", "\n\t \r\n", "x".repeat(4001), `${max}y`]) expect([bad.length, (await post(s.owner, g, bad)).status]).toEqual([bad.length, 400]);
    const ok = await post(s.owner, g, `  ${max}\n`);
    expect(ok.status).toBe(201);
    expect(ok.body.body).toHaveLength(4000);
    expect(await q("SELECT length(body)::int AS n FROM chat_messages WHERE id = $1", [ok.body.id])).toEqual([{ n: 4000 }]);
    const edit = (body: unknown) => call(h, "PATCH", `/chat/channels/${g}/messages/${ok.body.id}`, { token: s.owner.token, body: { body } });
    for (const bad of ["", "   ", "x".repeat(4001), null, 42]) expect([String(bad).slice(0, 10), (await edit(bad)).status]).toEqual([String(bad).slice(0, 10), 400]);
    expect((await edit(" short ")).body).toMatchObject({ body: "short", editedAt: expect.any(String) });
    // Text is kept as written (HTML included); rendering it safely is the client's job.
    const html = '<img src=x onerror="alert(1)"><script>alert(2)</script>';
    expect((await post(s.owner, g, html)).body.body).toBe(html);
    // Mentions: not uuids or too many are 400.
    expect((await call(h, "POST", `/chat/channels/${g}/messages`, { token: s.owner.token, body: { body: "x", mentions: ["nope"] } })).status).toBe(400);
    expect((await call(h, "POST", `/chat/channels/${g}/messages`, { token: s.owner.token, body: { body: "x", mentions: Array.from({ length: 21 }, () => s.owner.id) } })).status).toBe(400);
  });

  it("edit or delete by anyone but the author is 403 (a manager included); an author taken out of the channel gets 404", async () => {
    const s = await salon();
    const manager = await s.join("manager");
    const staff = await s.join("staff");
    const ch = (await named(s.owner, "Ops", [manager.id, staff.id])).body.id as string;
    const id = (await post(staff, ch, "mine")).body.id as string;
    for (const p of [s.owner, manager]) {
      expect((await call(h, "PATCH", `/chat/channels/${ch}/messages/${id}`, { token: p.token, body: { body: "theirs now" } })).status).toBe(403);
      expect((await call(h, "DELETE", `/chat/channels/${ch}/messages/${id}`, { token: p.token })).status).toBe(403);
    }
    expect((await call(h, "DELETE", `/chat/channels/${ch}/members/${staff.id}`, { token: manager.token })).status).toBe(204);
    expect((await call(h, "PATCH", `/chat/channels/${ch}/messages/${id}`, { token: staff.token, body: { body: "edit after leaving" } })).status).toBe(404);
    expect((await call(h, "DELETE", `/chat/channels/${ch}/messages/${id}`, { token: staff.token })).status).toBe(404);
    expect(await q("SELECT body, edited_at, deleted_at FROM chat_messages WHERE id = $1", [id])).toEqual([{ body: "mine", edited_at: null, deleted_at: null }]);
  });

  it("a deleted message is not the channel's last message, not unread, and a blank tombstone in the thread", async () => {
    const s = await salon();
    const desk = await s.join("receptionist");
    const g = (await general(s.owner)).id;
    await post(desk, g, "first");
    const last = (await post(desk, g, "secret oops")).body.id as string;
    expect((await general(s.owner)).lastMessage?.body).toBe("secret oops");
    expect((await call(h, "DELETE", `/chat/channels/${g}/messages/${last}`, { token: desk.token })).status).toBe(204);
    const v = await general(s.owner);
    expect(v.lastMessage).toMatchObject({ body: "first" });
    expect(v.unread).toBe(1);
    const thread = (await page(s.owner, g)).body.data as Array<{ id: string; body: string; deleted: boolean }>;
    expect(thread[0]).toMatchObject({ id: last, body: "", deleted: true });
    expect(JSON.stringify(thread)).not.toContain("secret oops");
    // Deleting all of them leaves no preview at all.
    const first = thread[1]!.id;
    await call(h, "DELETE", `/chat/channels/${g}/messages/${first}`, { token: desk.token });
    expect(await general(s.owner)).toMatchObject({ lastMessage: null, unread: 0 });
  });

  it("paging with every message at the same instant: no gaps or repeats at any page size; bad page params are 400", async () => {
    const s = await salon();
    const g = (await general(s.owner)).id;
    await q(
      "INSERT INTO chat_messages (tenant_id, channel_id, user_id, body, created_at) SELECT $1, $2, $3, 'tie ' || g, '2031-05-05T05:05:05.555Z' FROM generate_series(1, 7) g",
      [s.tenantId, g, s.owner.id],
    );
    const all = (await page(s.owner, g, "?limit=100")).body.data as Array<{ id: string }>;
    expect(all).toHaveLength(7);
    for (const limit of [1, 2, 3, 6, 7, 8]) {
      const seen: string[] = [];
      let cursor = "";
      let pages = 0;
      for (;;) {
        const r = await page(s.owner, g, `?limit=${limit}${cursor ? `&cursor=${cursor}` : ""}`);
        expect(r.status).toBe(200);
        pages++;
        seen.push(...r.body.data.map((m: { id: string }) => m.id));
        if (!r.body.next) break;
        cursor = r.body.next;
        if (pages > 20) throw new Error("paging never ended");
      }
      expect([limit, seen]).toEqual([limit, all.map((m) => m.id)]);
      expect([limit, pages]).toEqual([limit, Math.max(1, Math.ceil(7 / limit))]);
    }
    const enc = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
    for (const qs of ["?limit=0", "?limit=101", "?limit=abc", "?limit=1.5", `?cursor=${enc({ at: "x" })}`, `?cursor=${enc(["2030-01-01T00:00:00Z", "not-a-uuid"])}`, `?cursor=${enc(["never", all[0]!.id])}`, `?cursor=${"A".repeat(201)}`])
      expect([qs, (await page(s.owner, g, qs)).status]).toEqual([qs, 400]);
  });
});

/* ------------------------------------------------------------------ unread */

describe("unread", () => {
  it("own messages never count; reading one channel leaves the others; reading a channel I'm not in is 404 and reads nothing", async () => {
    const s = await salon();
    const desk = await s.join("receptionist");
    const staff = await s.join("staff");
    const g = (await general(s.owner)).id;
    const d = (await dm(desk, s.owner.id)).body.id as string;
    const other = (await dm(desk, staff.id)).body.id as string;
    for (let i = 0; i < 3; i++) await post(s.owner, g, `own ${i}`);
    expect((await general(s.owner)).unread).toBe(0);
    await post(desk, g, "g1");
    await post(desk, d, "d1");
    await post(desk, d, "d2");
    const byId = async () => Object.fromEntries((await channels(s.owner)).map((c) => [c.id, c.unread]));
    expect(await byId()).toEqual({ [g]: 1, [d]: 2 });
    expect((await call(h, "POST", `/chat/channels/${d}/read`, { token: s.owner.token })).status).toBe(204);
    expect(await byId()).toEqual({ [g]: 1, [d]: 0 });
    // A channel the owner isn't in (desk ↔ staff DM): 404, and the owner's own counts don't move.
    expect((await call(h, "POST", `/chat/channels/${other}/read`, { token: s.owner.token })).status).toBe(404);
    expect(await byId()).toEqual({ [g]: 1, [d]: 0 });
    // Newer messages after the read count again.
    await post(desk, d, "d3");
    expect(await byId()).toEqual({ [g]: 1, [d]: 1 });
  });
});

/* ------------------------------------------------------------------ permissions */

describe("permissions (role table: every role has chat.use)", () => {
  it("front desk and staff can chat, start DMs and channels, add people and leave; only team.manage takes others out", async () => {
    const s = await salon();
    const manager = await s.join("manager");
    const desk = await s.join("receptionist");
    const staff = await s.join("staff");
    for (const p of [manager, desk, staff]) {
      expect((await call(h, "GET", "/chat/people", { token: p.token })).status).toBe(200);
      expect((await post(p, (await general(p)).id, "hi")).status).toBe(201);
    }
    const ch = (await named(staff, "Stylists", [desk.id])).body.id as string;
    expect((await dm(staff, s.owner.id)).status).toBe(201);
    expect((await call(h, "POST", `/chat/channels/${ch}/members`, { token: desk.token, body: { userIds: [manager.id] } })).status).toBe(200);
    for (const p of [staff, desk]) expect((await call(h, "DELETE", `/chat/channels/${ch}/members/${manager.id}`, { token: p.token })).status).toBe(403);
    expect((await call(h, "DELETE", `/chat/channels/${ch}/members/${desk.id}`, { token: manager.token })).status).toBe(204);
    expect((await call(h, "DELETE", `/chat/channels/${ch}/members/${staff.id}`, { token: staff.token })).status).toBe(204);
  });

  it("chat.use revoked for a staff member: every chat route 403; granted back: works again", async () => {
    const s = await salon();
    const staff = await s.join("staff");
    const g = (await general(staff)).id;
    const mid = await membershipOf(staff.email);
    expect((await call(h, "PATCH", `/members/${mid}`, { token: s.owner.token, body: { permissions: { grant: [], revoke: ["chat.use"] } } })).status).toBe(200);
    const m = (await post(s.owner, g, "owner msg")).body.id as string;
    for (const [method, url, body] of [
      ["GET", "/chat/channels", undefined],
      ["POST", "/chat/channels", { kind: "channel", name: "x", memberIds: [] }],
      ["POST", `/chat/channels/${g}/members`, { userIds: [s.owner.id] }],
      ["DELETE", `/chat/channels/${g}/members/${staff.id}`, undefined],
      ["PATCH", `/chat/channels/${g}/messages/${m}`, { body: "x" }],
      ["DELETE", `/chat/channels/${g}/messages/${m}`, undefined],
    ] as const)
      expect([url, (await call(h, method, url, { token: staff.token, body })).status]).toEqual([url, 403]);
    expect((await call(h, "PATCH", `/members/${mid}`, { token: s.owner.token, body: { permissions: { grant: [], revoke: [] } } })).status).toBe(200);
    expect((await page(staff, g)).status).toBe(200);
  });

  it("someone whose chat.use is revoked isn't sent chat text through the bell or chat events", async () => {
    const s = await salon();
    const staff = await s.join("staff");
    const d = (await dm(s.owner, staff.id)).body.id as string;
    const g = (await general(s.owner)).id;
    expect((await call(h, "PATCH", `/members/${await membershipOf(staff.email)}`, { token: s.owner.token, body: { permissions: { grant: [], revoke: ["chat.use"] } } })).status).toBe(200);
    const sock = connect(staff.token);
    await ready(sock);
    const heard = hear(sock, "chat.message");
    await post(s.owner, d, "Confidential: payroll is late");
    await post(s.owner, g, "@staff see this", [staff.id]);
    await settle();
    expect({ bell: await chatNotes(staff.id, s.tenantId), events: heard }).toEqual({ bell: [], events: [] });
  });
});

/* ------------------------------------------------------------------ chat notifications through the notifier */

describe("chat notifications", () => {
  it("the 5-minute throttle at its boundary: 4m55s ago is still quiet, 5m05s ago tells again", async () => {
    const s = await salon();
    const desk = await s.join("receptionist");
    const d = (await dm(s.owner, desk.id)).body.id as string;
    await post(s.owner, d, "one");
    expect(await chatNotes(desk.id, s.tenantId)).toHaveLength(1);
    await q("UPDATE chat_members SET notified_at = now() - interval '4 minutes 55 seconds' WHERE channel_id = $1 AND user_id = $2", [d, desk.id]);
    await post(s.owner, d, "two");
    expect(await chatNotes(desk.id, s.tenantId)).toHaveLength(1);
    await q("UPDATE chat_members SET notified_at = now() - interval '5 minutes 5 seconds' WHERE channel_id = $1 AND user_id = $2", [d, desk.id]);
    await post(s.owner, d, "three");
    expect((await chatNotes(desk.id, s.tenantId)).map((n) => n.body)).toEqual(["one", "three"]);
  });

  it("the throttle is per channel and per person: a DM doesn't silence a mention elsewhere; each person mentioned is told once", async () => {
    const s = await salon();
    const desk = await s.join("receptionist");
    const staff = await s.join("staff");
    const d = (await dm(s.owner, desk.id)).body.id as string;
    const ch = (await named(s.owner, "Ops", [desk.id, staff.id])).body.id as string;
    await post(s.owner, d, "dm");
    await post(s.owner, ch, "@both", [desk.id, staff.id, desk.id]);
    await post(s.owner, ch, "@both again", [desk.id, staff.id]);
    // A mention from someone else in the same channel within 5 minutes is throttled too (per channel per person).
    await post(staff, ch, "@desk", [desk.id]);
    expect((await chatNotes(desk.id, s.tenantId)).map((n) => n.link)).toEqual([`/messages/${d}`, `/messages/${ch}`]);
    expect((await chatNotes(staff.id, s.tenantId)).map((n) => n.link)).toEqual([`/messages/${ch}`]);
  });

  it("a burst of DMs at once tells the other person once", async () => {
    const s = await salon();
    const desk = await s.join("receptionist");
    const d = (await dm(s.owner, desk.id)).body.id as string;
    const all = await Promise.all(Array.from({ length: 6 }, (_, i) => post(s.owner, d, `burst ${i}`)));
    expect(all.map((r) => r.status)).toEqual(Array(6).fill(201));
    expect(await chatNotes(desk.id, s.tenantId)).toHaveLength(1);
  });

  it("a chat post whose transaction fails after notifying leaves no message, no bell row, no event, no push, and doesn't use up the throttle", async () => {
    const s = await salon();
    const desk = await s.join("receptionist");
    const d = (await dm(s.owner, desk.id)).body.id as string;
    const sock = connect(desk.token);
    await ready(sock);
    const heard = [hear(sock, "notifications.changed"), hear(sock, "chat.message")];
    const original = notifier.notify.bind(notifier);
    const spy = jest.spyOn(notifier, "notify").mockImplementationOnce(async (tx, n) => {
      await original(tx, n);
      throw new Error("QA: fail after notify");
    });
    try {
      const r = await post(s.owner, d, "never sent");
      expect(r.status).toBe(500);
    } finally {
      spy.mockRestore();
    }
    await settle(600);
    expect(heard.flat()).toEqual([]);
    expect(await q("SELECT 1 FROM chat_messages WHERE channel_id = $1", [d])).toEqual([]);
    expect(await chatNotes(desk.id, s.tenantId)).toEqual([]);
    expect((await pushJobs()).filter((j) => j.kind === "send" && j.tenantId === s.tenantId)).toEqual([]);
    expect(await q("SELECT notified_at FROM chat_members WHERE channel_id = $1 AND user_id = $2", [d, desk.id])).toEqual([{ notified_at: null }]);
    // The next message notifies as normal.
    await post(s.owner, d, "now it works");
    expect((await chatNotes(desk.id, s.tenantId)).map((n) => n.body)).toEqual(["now it works"]);
  });

  it("only active members are told: a disabled member mentioned in a channel gets no row and no push", async () => {
    const s = await salon();
    const desk = await s.join("receptionist");
    const off = await s.join("staff");
    const ch = (await named(s.owner, "Ops", [desk.id, off.id])).body.id as string;
    await setStatus(s, off, "disabled");
    await post(s.owner, ch, "@all", [desk.id, off.id]);
    expect(await chatNotes(off.id, s.tenantId)).toEqual([]);
    expect(await chatNotes(desk.id, s.tenantId)).toHaveLength(1);
    const jobs = await until(pushJobs, (j) => j.some((x) => x.kind === "send" && x.tenantId === s.tenantId));
    const sends = jobs.filter((x) => x.kind === "send" && x.tenantId === s.tenantId) as Array<{ userIds: string[] }>;
    expect(sends.flatMap((x) => x.userIds)).toEqual([desk.id]);
  });
});

/* ------------------------------------------------------------------ what a push.send carries */

describe("push.send job contents", () => {
  it("carries ids, the kind and the link only: never a client's name or phone from the notice (low stock, review, chat)", async () => {
    const s = await salon();
    const desk = await s.join("receptionist");
    const NAME = "Priyanka Q. Clientname";
    const PHONE = "+919812345678";
    const notices = [
      { type: "low_stock", title: "Argan oil is running low", body: `2 left at Main (low at 5); last sold to ${NAME}`, link: "/inventory/00000000-0000-4000-8000-000000000001" },
      { type: "review_unhappy", title: `${NAME} rated their visit 2★`, body: `Haircut with Asha. "call me on ${PHONE}"`, link: "/reviews" },
    ];
    for (const n of notices) await withTenant(h.prisma, s.tenantId, (tx) => notifier.notify(tx, { tenantId: s.tenantId, userIds: [s.owner.id], ...n }));
    // The low-stock run's one summary push ("N items are low").
    await withTenant(h.prisma, s.tenantId, (tx) => notifier.pushSummary(tx, { tenantId: s.tenantId, userIds: [s.owner.id], type: "low_stock", link: "/inventory", lowStockCount: 2 }));
    const d = (await dm(desk, s.owner.id)).body.id as string;
    await post(desk, d, `${NAME} called, ring her back on ${PHONE}`);
    const jobs = await until(
      async () => (await pushJobs()).filter((x) => x.kind === "send" && x.tenantId === s.tenantId),
      (j) => j.length >= 4,
    );
    expect(jobs.map((j) => (j as { type: string }).type).sort()).toEqual(["chat_message", "low_stock", "low_stock", "review_unhappy"]);
    for (const j of jobs) {
      const allowed = ["kind", "link", "lowStockCount", "tenantId", "type", "userIds"];
      expect(Object.keys(j).filter((k) => !allowed.includes(k))).toEqual([]);
      const text = JSON.stringify(j);
      expect(text).not.toContain("Priyanka");
      expect(text).not.toContain("9812345678");
    }
  });

  it("a member disabled in a salon gets no push.send from it any more", async () => {
    const s = await salon();
    const desk = await s.join("receptionist");
    await setStatus(s, desk, "disabled");
    const out = await withTenant(h.prisma, s.tenantId, (tx) => notifier.notify(tx, { tenantId: s.tenantId, userIds: [desk.id], type: "qa_after_disable", title: "x" }));
    expect(out.userIds).toEqual([]);
    await settle();
    expect((await pushJobs()).filter((x) => x.kind === "send" && x.tenantId === s.tenantId && x.type === "qa_after_disable")).toEqual([]);
  });
});

/* ------------------------------------------------------------------ push routes */

function device(host = "fcm.googleapis.com") {
  const ecdh = createECDH("prime256v1");
  ecdh.generateKeys();
  return {
    endpoint: `https://${host}/fcm/send/${randomBytes(12).toString("hex")}`,
    keys: { p256dh: ecdh.getPublicKey().toString("base64url"), auth: randomBytes(16).toString("base64url") },
    expirationTime: null as number | null,
  };
}
const subscribe = (token: string, body: unknown, ua = "QA/1.0") => call(h, "POST", "/push/subscribe", { token, body, headers: { "user-agent": ua } });

describe("push routes", () => {
  it("the subscribe body: only https endpoints, base64url keys of the right size, a sane expiry", async () => {
    const o = await register(h);
    const d = device();
    const bad: Array<[string, unknown]> = [
      ["http", { ...d, endpoint: d.endpoint.replace("https:", "http:") }],
      ["ftp", { ...d, endpoint: "ftp://push.example.test/x" }],
      ["javascript", { ...d, endpoint: "javascript:alert(1)" }],
      ["data", { ...d, endpoint: "data:text/plain,hi" }],
      ["too long", { ...d, endpoint: `https://fcm.googleapis.com/fcm/send/${"a".repeat(2030)}` }],
      ["unknown host", { ...d, endpoint: "https://push.example.test/x" }],
      ["look-alike host", { ...d, endpoint: "https://fcm.googleapis.com.evil.test/x" }],
      ["port", { ...d, endpoint: "https://fcm.googleapis.com:8443/fcm/send/x" }],
      ["ip", { ...d, endpoint: "https://127.0.0.1/x" }],
      ["credentials", { ...d, endpoint: "https://u:p@fcm.googleapis.com/fcm/send/x" }],
      ["p256dh standard base64", { ...d, keys: { ...d.keys, p256dh: `${d.keys.p256dh.slice(0, 80)}+/+/+/+` } }],
      ["p256dh 79", { ...d, keys: { ...d.keys, p256dh: "A".repeat(79) } }],
      ["p256dh 101", { ...d, keys: { ...d.keys, p256dh: "A".repeat(101) } }],
      ["auth 15", { ...d, keys: { ...d.keys, auth: "A".repeat(15) } }],
      ["auth 33", { ...d, keys: { ...d.keys, auth: "A".repeat(33) } }],
      ["auth missing", { ...d, keys: { p256dh: d.keys.p256dh } }],
      ["keys not an object", { ...d, keys: "x" }],
      ["expiry negative", { ...d, expirationTime: -1 }],
      ["expiry fractional", { ...d, expirationTime: 1.5 }],
      ["expiry string", { ...d, expirationTime: "tomorrow" }],
    ];
    for (const [what, body] of bad) expect([what, (await subscribe(o.token, body)).status]).toEqual([what, 400]);
    expect(await q("SELECT count(*)::int AS n FROM push_subscriptions s JOIN users u ON u.id = s.user_id WHERE u.email = $1", [o.email])).toEqual([{ n: 0 }]);
    // The database refuses an http endpoint too (CHECK), whatever writes it.
    await expect(q("INSERT INTO push_subscriptions (user_id, endpoint, keys) VALUES ($1, 'http://x.test/a', '{}')", [await userIdOf(o.email)])).rejects.toThrow(/push_subscriptions_endpoint_check/);
    // The longest allowed endpoint is fine; a very long user agent is cut to 400.
    const long = { ...d, endpoint: `https://fcm.googleapis.com/fcm/send/${"a".repeat(2048 - "https://fcm.googleapis.com/fcm/send/".length)}` };
    expect((await subscribe(o.token, long, "U".repeat(1000))).status).toBe(200);
    expect(await q("SELECT length(user_agent)::int AS n FROM push_subscriptions WHERE endpoint = $1", [long.endpoint])).toEqual([{ n: 400 }]);
  });

  it("an endpoint moved to another person takes the new keys and user agent; the first person can no longer remove it", async () => {
    const a = await register(h);
    const b = await register(h);
    const d = device();
    await subscribe(a.token, d, "Browser A");
    const newKeys = device().keys;
    const moved = await subscribe(b.token, { ...d, keys: newKeys, expirationTime: Date.parse("2032-01-01T00:00:00Z") }, "Browser B");
    expect(moved.status).toBe(200);
    const [row] = await q("SELECT s.keys, s.user_agent, s.expires_at, u.email FROM push_subscriptions s JOIN users u ON u.id = s.user_id WHERE s.endpoint = $1", [d.endpoint]);
    expect(row).toEqual({ keys: newKeys, user_agent: "Browser B", expires_at: new Date("2032-01-01T00:00:00Z"), email: b.email });
    expect((await subscribe(a.token, device())).body.devices).toBe(1);
    expect((await call(h, "DELETE", "/push/subscribe", { token: a.token, body: { endpoint: d.endpoint } })).status).toBe(204);
    expect(await q("SELECT 1 FROM push_subscriptions WHERE endpoint = $1", [d.endpoint])).toHaveLength(1);
    // Moving back and forth keeps one row.
    await subscribe(a.token, d);
    await subscribe(b.token, d);
    expect(await q("SELECT count(*)::int AS n FROM push_subscriptions WHERE endpoint = $1", [d.endpoint])).toEqual([{ n: 1 }]);
  });

  it("unsubscribe: only my endpoint; another salon's member can't remove mine; odd bodies are 400 or harmless", async () => {
    const a = await salon();
    const b = await salon();
    const d = device();
    await subscribe(a.owner.token, d);
    expect((await call(h, "DELETE", "/push/subscribe", { token: b.owner.token, body: { endpoint: d.endpoint } })).status).toBe(204);
    expect(await q("SELECT 1 FROM push_subscriptions WHERE endpoint = $1", [d.endpoint])).toHaveLength(1);
    expect((await call(h, "DELETE", "/push/subscribe", { token: a.owner.token, body: { endpoint: "not a url" } })).status).toBe(400);
    expect((await call(h, "DELETE", "/push/subscribe", { token: a.owner.token, body: { endpoint: "x".repeat(3000) } })).status).toBe(400);
    expect((await call(h, "DELETE", "/push/subscribe", { token: a.owner.token, body: { endpoint: d.endpoint.replace("https:", "http:") } })).status).toBe(204);
    expect(await q("SELECT 1 FROM push_subscriptions WHERE endpoint = $1", [d.endpoint])).toHaveLength(1);
    expect((await call(h, "DELETE", "/push/subscribe", { token: a.owner.token, body: { endpoint: d.endpoint } })).status).toBe(204);
    expect(await q("SELECT 1 FROM push_subscriptions WHERE endpoint = $1", [d.endpoint])).toEqual([]);
  });

  it("GET /push/key is 404 PUSH_OFF unless all three VAPID settings are there", async () => {
    const partial = await openHarness({
      VAPID_PUBLIC_KEY: "BKp7r2vS8Ue2mZ7bQxPZ3tY3mK0b9hJ6fQ2yP9n8gC1xZ5w4vT3uS2rQ1pO0nM9lK8jI7hG6fE5dC4bA3zY2xW1v0",
      VAPID_PRIVATE_KEY: "q1w2e3r4t5y6u7i8o9p0a1s2d3f4g5h6j7k8l9z0x1c",
    });
    try {
      const r = await call(partial, "GET", "/push/key", { token: (await register(partial)).token });
      expect(r.status).toBe(404);
      expect(r.body.error.code).toBe("PUSH_OFF");
    } finally {
      await partial.close();
    }
  });
});
