// Phase 14 team chat (PLAN.md §2J "Messages: internal team chat, channels + DMs", §6 `/chat/channels`,
// `/chat/channels/:id/messages`, §7 "team chat": every role): the salon's General channel (everyone active is in it),
// named channels, one DM per pair even when both open it at once, paging that stays stable when times are equal,
// unread counts (others' messages since I read), edit and soft delete by the author only, a DM or a mention telling
// the person at most once per channel every 5 minutes, chat.use, 404 for anyone not in the channel (another salon's
// included), and live events only to the channel's members.
import { DEMO } from "@salon/db";
import { io, type Socket } from "socket.io-client";
import { expectIsolated, type Probe } from "./isolation";
import { NotifyUserService } from "../src/modules/notify-user/notify-user.service";
import { call, type Harness, joinAs, listen, openHarness, register } from "./support";

let h: Harness;
let base = "";
const sockets: Socket[] = [];
beforeAll(async () => {
  h = await openHarness();
  base = await listen(h);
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

const channels = async (p: Person) => {
  const r = await call(h, "GET", "/chat/channels", { token: p.token });
  expect(r.status).toBe(200);
  return r.body.data as Array<{ id: string; kind: string; name: string; unread: number; withUserId: string | null; members: Array<{ userId: string }>; lastMessage: { body: string } | null }>;
};
const dm = (p: Person, userId: string) => call(h, "POST", "/chat/channels", { token: p.token, body: { kind: "dm", userId } });
const post = (p: Person, ch: string, body: string, mentions: string[] = []) => call(h, "POST", `/chat/channels/${ch}/messages`, { token: p.token, body: { body, mentions } });
const page = (p: Person, ch: string, qs = "") => call(h, "GET", `/chat/channels/${ch}/messages${qs}`, { token: p.token });
const bell = async (p: Person) => (await call(h, "GET", "/notifications", { token: p.token })).body.data as Array<{ type: string; title: string; body: string; link: string }>;

function connect(token: string): Socket {
  const s = io(base, { path: "/socket.io", transports: ["websocket"], auth: { token }, reconnection: false, forceNew: true });
  sockets.push(s);
  return s;
}
const ready = (s: Socket) => new Promise<void>((res, rej) => {
  const t = setTimeout(() => rej(new Error("no ready")), 3000);
  s.once("ready", () => (clearTimeout(t), res()));
});
/** Every `event` a socket hears from now on. */
function hear(s: Socket, event: string) {
  const got: Array<Record<string, unknown>> = [];
  s.on(event, (p: Record<string, unknown>) => got.push(p));
  return got;
}
const settle = (ms = 300) => new Promise((r) => setTimeout(r, ms));

describe("General", () => {
  it("every active member is in the salon's General channel from the start, first in the list", async () => {
    const s = await salon();
    const desk = await s.join("receptionist");
    const staff = await s.join("staff");
    for (const p of [s.owner, desk, staff]) {
      const list = await channels(p);
      expect(list[0]).toMatchObject({ kind: "general", name: "General", unread: 0 });
      expect(list[0]!.members.map((m) => m.userId).sort()).toEqual([s.owner.id, desk.id, staff.id].sort());
    }
    expect(await q("SELECT count(*)::int AS n FROM chat_channels WHERE tenant_id = $1 AND key = 'general'", [s.tenantId])).toEqual([{ n: 1 }]);
  });

  it("salons that existed before Phase 14 got theirs too (the migration), with every active member", async () => {
    for (const t of [DEMO.glow.id, DEMO.urban.id]) {
      const [g] = await q("SELECT id FROM chat_channels WHERE tenant_id = $1 AND key = 'general'", [t]);
      expect(g).toBeDefined();
      const missing = await q(
        "SELECT m.user_id FROM memberships m WHERE m.tenant_id = $1 AND m.status = 'active' AND NOT EXISTS (SELECT 1 FROM chat_members c WHERE c.channel_id = $2 AND c.user_id = m.user_id)",
        [t, g.id],
      );
      expect(missing).toEqual([]);
    }
  });

  it("a disabled member who comes back is in General again; nobody can be added to or taken out of General", async () => {
    const s = await salon();
    const desk = await s.join("receptionist");
    const general = (await channels(s.owner))[0]!.id;
    await q("DELETE FROM chat_members WHERE channel_id = $1 AND user_id = $2", [general, desk.id]);
    const mid = await membershipOf(desk.email);
    expect((await call(h, "PATCH", `/members/${mid}`, { token: s.owner.token, body: { status: "disabled" } })).status).toBe(200);
    expect((await call(h, "PATCH", `/members/${mid}`, { token: s.owner.token, body: { status: "active" } })).status).toBe(200);
    expect(await q("SELECT 1 FROM chat_members WHERE channel_id = $1 AND user_id = $2", [general, desk.id])).toHaveLength(1);
    expect((await call(h, "POST", `/chat/channels/${general}/members`, { token: s.owner.token, body: { userIds: [desk.id] } })).status).toBe(400);
    expect((await call(h, "DELETE", `/chat/channels/${general}/members/${desk.id}`, { token: s.owner.token })).status).toBe(400);
  });
});

describe("people", () => {
  it("lists the salon's active members to chat with, me first (not other salons', not disabled ones)", async () => {
    const s = await salon();
    const desk = await s.join("receptionist");
    const off = await s.join("staff");
    await salon();
    expect((await call(h, "PATCH", `/members/${await membershipOf(off.email)}`, { token: s.owner.token, body: { status: "disabled" } })).status).toBe(200);
    const r = await call(h, "GET", "/chat/people", { token: desk.token });
    expect(r.status).toBe(200);
    expect(r.body.data).toEqual([
      { userId: desk.id, name: "receptionist", role: "receptionist", isYou: true },
      { userId: s.owner.id, name: "Test Owner", role: "owner", isYou: false },
    ]);
  });
});

describe("DMs", () => {
  it("one per pair: opening again (either side) gives the same one (201 then 200)", async () => {
    const s = await salon();
    const desk = await s.join("receptionist");
    const first = await dm(s.owner, desk.id);
    expect(first.status).toBe(201);
    expect(first.body).toMatchObject({ kind: "dm", withUserId: desk.id, name: "receptionist" });
    const again = await dm(s.owner, desk.id);
    expect(again.status).toBe(200);
    expect(again.body.id).toBe(first.body.id);
    const theirs = await dm(desk, s.owner.id);
    expect(theirs.status).toBe(200);
    expect(theirs.body).toMatchObject({ id: first.body.id, withUserId: s.owner.id });
  });

  it("both opening it at the same moment still makes one", async () => {
    const s = await salon();
    const desk = await s.join("receptionist");
    const all = await Promise.all(Array.from({ length: 8 }, (_, i) => (i % 2 ? dm(s.owner, desk.id) : dm(desk, s.owner.id))));
    expect(all.map((r) => r.status).every((c) => c === 200 || c === 201)).toBe(true);
    expect(new Set(all.map((r) => r.body.id)).size).toBe(1);
    expect(all.filter((r) => r.status === 201)).toHaveLength(1);
    expect(await q("SELECT count(*)::int AS n FROM chat_channels WHERE tenant_id = $1 AND kind = 'dm'", [s.tenantId])).toEqual([{ n: 1 }]);
  });

  it("not with yourself (400), nor with someone outside the salon or unknown (404); the body is checked (400)", async () => {
    const s = await salon();
    const other = await salon();
    expect((await dm(s.owner, s.owner.id)).status).toBe(400);
    expect((await dm(s.owner, other.owner.id)).status).toBe(404);
    expect((await dm(s.owner, "00000000-0000-4000-8000-000000000000")).status).toBe(404);
    expect((await call(h, "POST", "/chat/channels", { token: s.owner.token, body: { kind: "dm", userId: "nope" } })).status).toBe(400);
    expect((await call(h, "POST", "/chat/channels", { token: s.owner.token, body: { kind: "room" } })).status).toBe(400);
    expect((await call(h, "POST", "/chat/channels", { token: s.owner.token, body: { kind: "channel", name: "  " } })).status).toBe(400);
  });
});

describe("named channels and their people", () => {
  it("made with the people picked; someone not in it gets 404 on everything; taken out, they get 404 too", async () => {
    const s = await salon();
    const desk = await s.join("receptionist");
    const staff = await s.join("staff");
    const made = await call(h, "POST", "/chat/channels", { token: s.owner.token, body: { kind: "channel", name: "Front desk", memberIds: [desk.id] } });
    expect(made.status).toBe(201);
    expect(made.body).toMatchObject({ kind: "channel", name: "Front desk" });
    const ch = made.body.id as string;
    const msg = (await post(desk, ch, "Hello desk")).body.id as string;
    const outsider: Probe[] = [
      { method: "GET", url: `/chat/channels/${ch}/messages` },
      { method: "POST", url: `/chat/channels/${ch}/messages`, body: { body: "hi" } },
      { method: "PATCH", url: `/chat/channels/${ch}/messages/${msg}`, body: { body: "edited" } },
      { method: "DELETE", url: `/chat/channels/${ch}/messages/${msg}` },
      { method: "POST", url: `/chat/channels/${ch}/read` },
      { method: "POST", url: `/chat/channels/${ch}/members`, body: { userIds: [staff.id] } },
      { method: "DELETE", url: `/chat/channels/${ch}/members/${desk.id}` },
    ];
    await expectIsolated(h, staff.token, outsider);
    expect((await channels(staff)).map((c) => c.id)).not.toContain(ch);

    // Any member adds people; a receptionist can't take others out (403) but can leave.
    expect((await call(h, "POST", `/chat/channels/${ch}/members`, { token: desk.token, body: { userIds: [staff.id] } })).status).toBe(200);
    expect((await page(staff, ch)).status).toBe(200);
    expect((await call(h, "DELETE", `/chat/channels/${ch}/members/${staff.id}`, { token: desk.token })).status).toBe(403);
    expect((await call(h, "DELETE", `/chat/channels/${ch}/members/${staff.id}`, { token: s.owner.token })).status).toBe(204);
    expect((await page(staff, ch)).status).toBe(404);
    expect((await call(h, "DELETE", `/chat/channels/${ch}/members/${desk.id}`, { token: desk.token })).status).toBe(204);
    expect((await page(desk, ch)).status).toBe(404);
    // People from elsewhere can't be added.
    const other = await salon();
    expect((await call(h, "POST", `/chat/channels/${ch}/members`, { token: s.owner.token, body: { userIds: [other.owner.id] } })).status).toBe(400);
    expect((await call(h, "POST", "/chat/channels", { token: s.owner.token, body: { kind: "channel", name: "X", memberIds: [other.owner.id] } })).status).toBe(400);
  });

  it("someone taken out of a channel stops getting its events at once", async () => {
    const s = await salon();
    const desk = await s.join("receptionist");
    const ch = (await call(h, "POST", "/chat/channels", { token: s.owner.token, body: { kind: "channel", name: "Ops", memberIds: [desk.id] } })).body.id as string;
    const sock = connect(desk.token);
    await ready(sock);
    const heard = hear(sock, "chat.message");
    await post(s.owner, ch, "one");
    await settle();
    expect(heard).toEqual([expect.objectContaining({ channelId: ch, action: "created" })]);
    expect((await call(h, "DELETE", `/chat/channels/${ch}/members/${desk.id}`, { token: s.owner.token })).status).toBe(204);
    await post(s.owner, ch, "two");
    await settle();
    expect(heard).toHaveLength(1);
  });
});

describe("messages", () => {
  it("post, then page newest first with a cursor that is stable when times are equal", async () => {
    const s = await salon();
    const general = (await channels(s.owner))[0]!.id;
    for (let i = 0; i < 3; i++) expect((await post(s.owner, general, `m${i}`)).status).toBe(201);
    // Seven more at exactly the same instant (as a burst in one transaction would be).
    await q(
      "INSERT INTO chat_messages (tenant_id, channel_id, user_id, body, created_at) SELECT $1, $2, $3, 'same ' || g, '2030-01-01T00:00:00Z' FROM generate_series(1, 7) g",
      [s.tenantId, general, s.owner.id],
    );
    const seen: string[] = [];
    let cursor = "";
    for (let i = 0; i < 10; i++) {
      const r = await page(s.owner, general, `?limit=3${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
      expect(r.status).toBe(200);
      seen.push(...r.body.data.map((m: { id: string }) => m.id));
      if (!r.body.next) break;
      cursor = r.body.next;
    }
    expect(seen).toHaveLength(10);
    expect(new Set(seen).size).toBe(10);
    const all = (await page(s.owner, general, "?limit=100")).body.data as Array<{ id: string; body: string }>;
    expect(all.map((m) => m.id)).toEqual(seen);
    expect(all.slice(-3).map((m) => m.body)).toEqual(["m2", "m1", "m0"]);
    expect((await page(s.owner, general, "?cursor=garbage")).status).toBe(400);
    expect((await page(s.owner, general, "?limit=500")).status).toBe(400);
  });

  it("is checked: empty or too long is 400", async () => {
    const s = await salon();
    const general = (await channels(s.owner))[0]!.id;
    expect((await post(s.owner, general, "   ")).status).toBe(400);
    expect((await post(s.owner, general, "x".repeat(4001))).status).toBe(400);
    expect((await call(h, "POST", `/chat/channels/${general}/messages`, { token: s.owner.token, body: {} })).status).toBe(400);
    expect((await call(h, "POST", `/chat/channels/not-a-uuid/messages`, { token: s.owner.token, body: { body: "x" } })).status).toBe(400);
  });

  it("only the author edits or deletes; a delete is soft (the thread shows it deleted)", async () => {
    const s = await salon();
    const desk = await s.join("receptionist");
    const general = (await channels(s.owner))[0]!.id;
    const id = (await post(desk, general, "Typo hree")).body.id as string;
    expect((await call(h, "PATCH", `/chat/channels/${general}/messages/${id}`, { token: s.owner.token, body: { body: "hijack" } })).status).toBe(403);
    expect((await call(h, "DELETE", `/chat/channels/${general}/messages/${id}`, { token: s.owner.token })).status).toBe(403);
    const ed = await call(h, "PATCH", `/chat/channels/${general}/messages/${id}`, { token: desk.token, body: { body: "Typo here" } });
    expect(ed.status).toBe(200);
    expect(ed.body).toMatchObject({ body: "Typo here", deleted: false, editedAt: expect.any(String) });
    expect((await call(h, "DELETE", `/chat/channels/${general}/messages/${id}`, { token: desk.token })).status).toBe(204);
    expect((await page(s.owner, general)).body.data[0]).toMatchObject({ id, body: "", deleted: true, editedAt: null });
    expect((await q("SELECT body, deleted_at FROM chat_messages WHERE id = $1", [id]))[0]).toMatchObject({ body: "Typo here", deleted_at: expect.any(Date) });
    expect((await call(h, "PATCH", `/chat/channels/${general}/messages/${id}`, { token: desk.token, body: { body: "again" } })).status).toBe(404);
    expect((await call(h, "DELETE", `/chat/channels/${general}/messages/${id}`, { token: desk.token })).status).toBe(404);
    // A message id from another channel is not found in this one.
    const d = (await dm(s.owner, desk.id)).body.id as string;
    const inDm = (await post(s.owner, d, "private")).body.id as string;
    expect((await call(h, "PATCH", `/chat/channels/${general}/messages/${inDm}`, { token: s.owner.token, body: { body: "x" } })).status).toBe(404);
  });
});

describe("unread", () => {
  it("counts others' messages after I last read (not mine, not deleted ones); reading sets it to 0", async () => {
    const s = await salon();
    const desk = await s.join("receptionist");
    const general = (await channels(s.owner))[0]!.id;
    await post(desk, general, "a");
    const b = (await post(desk, general, "b")).body.id as string;
    await post(desk, general, "c");
    await post(s.owner, general, "mine");
    // The owner posted after them: posting counts as reading up to there.
    expect((await channels(s.owner))[0]!.unread).toBe(0);
    await post(desk, general, "d");
    await post(desk, general, "e");
    expect((await channels(s.owner))[0]!.unread).toBe(2);
    expect((await channels(desk))[0]!.unread).toBe(0);
    await call(h, "DELETE", `/chat/channels/${general}/messages/${b}`, { token: desk.token });
    await q("UPDATE chat_members SET last_read_at = NULL WHERE channel_id = $1 AND user_id = $2", [general, s.owner.id]);
    expect((await channels(s.owner))[0]!.unread).toBe(4);
    expect((await call(h, "POST", `/chat/channels/${general}/read`, { token: s.owner.token })).status).toBe(204);
    expect((await channels(s.owner))[0]).toMatchObject({ unread: 0, lastMessage: { body: "e" } });
  });
});

describe("chat notifications", () => {
  it("a DM tells the other person (bell, link to the chat) at most once per channel every 5 minutes", async () => {
    const s = await salon();
    const desk = await s.join("receptionist");
    const d = (await dm(s.owner, desk.id)).body.id as string;
    await post(s.owner, d, "Can you cover at 3?");
    await post(s.owner, d, "Please?");
    let notes = (await bell(desk)).filter((n) => n.type === "chat_message");
    expect(notes).toEqual([expect.objectContaining({ title: "Test Owner sent you a message", body: "Can you cover at 3?", link: `/messages/${d}` })]);
    expect((await bell(s.owner)).filter((n) => n.type === "chat_message")).toEqual([]);
    // Six minutes on, the next one tells them again.
    await q("UPDATE chat_members SET notified_at = now() - interval '6 minutes' WHERE channel_id = $1", [d]);
    await post(s.owner, d, "Still there?");
    notes = (await bell(desk)).filter((n) => n.type === "chat_message");
    expect(notes).toHaveLength(2);
  });

  it("in a channel only the people mentioned are told (and only if they're in it)", async () => {
    const s = await salon();
    const desk = await s.join("receptionist");
    const staff = await s.join("staff");
    const ch = (await call(h, "POST", "/chat/channels", { token: s.owner.token, body: { kind: "channel", name: "Ops", memberIds: [desk.id] } })).body.id as string;
    await post(s.owner, ch, "@receptionist look at this", [desk.id, staff.id, s.owner.id]);
    expect((await bell(desk)).filter((n) => n.type === "chat_message")).toEqual([expect.objectContaining({ title: "Test Owner mentioned you in Ops", link: `/messages/${ch}` })]);
    expect((await bell(staff)).filter((n) => n.type === "chat_message")).toEqual([]);
    expect((await bell(s.owner)).filter((n) => n.type === "chat_message")).toEqual([]);
    await post(s.owner, ch, "no mention");
    expect((await bell(desk)).filter((n) => n.type === "chat_message")).toHaveLength(1);
  });
});

describe("live events", () => {
  it("chat.message goes to the channel's members only (by their own rooms)", async () => {
    const s = await salon();
    const desk = await s.join("receptionist");
    const staff = await s.join("staff");
    const d = (await dm(s.owner, desk.id)).body.id as string;
    const [sd, ss] = [connect(desk.token), connect(staff.token)];
    await Promise.all([ready(sd), ready(ss)]);
    const [gd, gs] = [hear(sd, "chat.message"), hear(ss, "chat.message")];
    const id = (await post(s.owner, d, "just us")).body.id as string;
    await settle();
    expect(gd).toEqual([{ channelId: d, messageId: id, action: "created" }]);
    expect(gs).toEqual([]);
  });
});

describe("permissions and salons", () => {
  it("without chat.use (revoked for this member) every chat route is 403", async () => {
    const s = await salon();
    const desk = await s.join("receptionist");
    const general = (await channels(desk))[0]!.id;
    expect((await call(h, "PATCH", `/members/${await membershipOf(desk.email)}`, { token: s.owner.token, body: { permissions: { grant: [], revoke: ["chat.use"] } } })).status).toBe(200);
    for (const [m, url, body] of [
      ["GET", "/chat/channels", undefined],
      ["GET", "/chat/people", undefined],
      ["POST", "/chat/channels", { kind: "dm", userId: s.owner.id }],
      ["GET", `/chat/channels/${general}/messages`, undefined],
      ["POST", `/chat/channels/${general}/messages`, { body: "x" }],
      ["POST", `/chat/channels/${general}/read`, undefined],
    ] as const)
      expect([url, (await call(h, m, url, { token: desk.token, body })).status]).toEqual([url, 403]);
    expect((await call(h, "GET", "/chat/channels")).status).toBe(401);
  });

  it("another salon's channel and message ids are 404 on every route (posting to it included)", async () => {
    const a = await salon();
    const b = await salon();
    const desk = await a.join("receptionist");
    const general = (await channels(a.owner))[0]!.id;
    const d = (await dm(a.owner, desk.id)).body.id as string;
    const msg = (await post(a.owner, general, "salon A only")).body.id as string;
    const probes: Probe[] = [];
    for (const ch of [general, d])
      probes.push(
        { method: "GET", url: `/chat/channels/${ch}/messages` },
        { method: "POST", url: `/chat/channels/${ch}/messages`, body: { body: "from salon B" } },
        { method: "PATCH", url: `/chat/channels/${ch}/messages/${msg}`, body: { body: "x" } },
        { method: "DELETE", url: `/chat/channels/${ch}/messages/${msg}` },
        { method: "POST", url: `/chat/channels/${ch}/read` },
        { method: "POST", url: `/chat/channels/${ch}/members`, body: { userIds: [b.owner.id] } },
        { method: "DELETE", url: `/chat/channels/${ch}/members/${desk.id}` },
      );
    probes.push({ method: "POST", url: "/chat/channels", body: { kind: "dm", userId: desk.id } });
    await expectIsolated(h, b.owner.token, probes);
    expect((await channels(b.owner)).map((c) => c.id)).not.toContain(general);
    expect(await q("SELECT count(*)::int AS n FROM chat_messages WHERE channel_id = $1", [general])).toEqual([{ n: 1 }]);
  });
});

/* ---------------- Phase 14 code review and QA fixes ---------------- */

describe("review fixes", () => {
  it("#4 both people in a DM posting at once, many times: no deadlock, every message kept", async () => {
    const s = await salon();
    const desk = await s.join("receptionist");
    const ch = (await dm(s.owner, desk.id)).body.id as string;
    const rounds = 8;
    const all = await Promise.all(Array.from({ length: rounds }, (_, i) => [post(s.owner, ch, `o${i}`), post(desk, ch, `d${i}`)]).flat());
    expect(all.map((r) => r.status)).toEqual(Array(rounds * 2).fill(201));
    expect(await q("SELECT count(*)::int AS n FROM chat_messages WHERE channel_id = $1", [ch])).toEqual([{ n: rounds * 2 }]);
  });

  it("#8 creating a channel, adding and removing people are audited", async () => {
    const s = await salon();
    const desk = await s.join("receptionist");
    const staff = await s.join("staff");
    const ch = (await call(h, "POST", "/chat/channels", { token: s.owner.token, body: { kind: "channel", name: "Front", memberIds: [desk.id] } })).body.id as string;
    expect((await call(h, "POST", `/chat/channels/${ch}/members`, { token: s.owner.token, body: { userIds: [staff.id] } })).status).toBe(200);
    expect((await call(h, "DELETE", `/chat/channels/${ch}/members/${staff.id}`, { token: s.owner.token })).status).toBe(204);
    const rows = await q("SELECT action, entity_id, user_id, diff FROM audit_logs WHERE tenant_id = $1 AND action LIKE 'chat.%' ORDER BY created_at", [s.tenantId]);
    expect(rows.map((r) => [r.action, r.entity_id, r.user_id])).toEqual([
      ["chat.channel.create", ch, s.owner.id],
      ["chat.member.add", ch, s.owner.id],
      ["chat.member.remove", ch, s.owner.id],
    ]);
    expect(rows[0].diff).toEqual({ name: "Front", memberIds: [desk.id] });
    expect(rows[1].diff).toEqual({ userIds: [staff.id] });
    expect(rows[2].diff).toEqual({ userId: staff.id, left: false });
  });

  it("#9 ids in any case: lowercased, de-duplicated, and a DM to yourself refused however it is spelled", async () => {
    const s = await salon();
    const desk = await s.join("receptionist");
    const up = desk.id.toUpperCase();
    expect((await dm(s.owner, s.owner.id.toUpperCase())).status).toBe(400);
    const made = await call(h, "POST", "/chat/channels", { token: s.owner.token, body: { kind: "channel", name: "Case", memberIds: [up, desk.id, up] } });
    expect(made.status).toBe(201);
    expect(made.body.members.map((m: { userId: string }) => m.userId).sort()).toEqual([s.owner.id, desk.id].sort());
    // The same DM, opened with the id in capitals, is the one DM.
    const a = await dm(s.owner, desk.id);
    const b = await dm(s.owner, up);
    expect(b.status).toBe(200);
    expect(b.body.id).toBe(a.body.id);
    // Leaving with your own id in capitals is leaving (not "taking someone else out", which needs team.manage).
    expect((await call(h, "DELETE", `/chat/channels/${made.body.id}/members/${desk.id.toUpperCase()}`, { token: desk.token })).status).toBe(204);
  });

  it("#10 someone re-activated starts General with nothing unread", async () => {
    const s = await salon();
    const desk = await s.join("receptionist");
    const general = (await channels(s.owner))[0]!.id;
    const mid = await membershipOf(desk.email);
    expect((await call(h, "PATCH", `/members/${mid}`, { token: s.owner.token, body: { status: "disabled" } })).status).toBe(200);
    for (const t of ["while you were away 1", "while you were away 2"]) expect((await post(s.owner, general, t)).status).toBe(201);
    expect((await call(h, "PATCH", `/members/${mid}`, { token: s.owner.token, body: { status: "active" } })).status).toBe(200);
    const g = (await channels(desk)).find((c) => c.id === general)!;
    expect(g.unread).toBe(0);
    // The history is still there to read.
    expect((await page(desk, general)).body.data.map((m: { body: string }) => m.body)).toEqual(expect.arrayContaining(["while you were away 1", "while you were away 2"]));
  });

  it("QA: without chat.use (revoked) nothing of a DM or a mention reaches them: no bell row, no push.send, no chat event", async () => {
    const notifier = h.app.get(NotifyUserService);
    await notifier.ready;
    const s = await salon();
    const staff = await s.join("staff");
    const ch = (await dm(s.owner, staff.id)).body.id as string;
    const general = (await channels(s.owner))[0]!.id;
    expect((await call(h, "PATCH", `/members/${await membershipOf(staff.email)}`, { token: s.owner.token, body: { permissions: { grant: [], revoke: ["chat.use"] } } })).status).toBe(200);
    const sock = connect(staff.token);
    await ready(sock);
    const heard = hear(sock, "chat.message");
    expect((await post(s.owner, ch, "Secret for you")).status).toBe(201);
    expect((await post(s.owner, general, "@staff look", [staff.id])).status).toBe(201);
    await settle(600);
    expect(heard).toEqual([]);
    expect(await q("SELECT count(*)::int AS n FROM in_app_notifications WHERE user_id = $1 AND type = 'chat_message'", [staff.id])).toEqual([{ n: 0 }]);
    const jobs = (await notifier.pushQueue!.getJobs(["waiting", "delayed", "prioritized", "active", "completed"])).map((j) => j.data);
    expect(jobs.filter((j) => j.kind === "send" && j.tenantId === s.tenantId && j.userIds.includes(staff.id))).toEqual([]);
    // Given chat.use back, the history is there.
    expect((await call(h, "PATCH", `/members/${await membershipOf(staff.email)}`, { token: s.owner.token, body: { permissions: { grant: [], revoke: [] } } })).status).toBe(200);
    expect((await page(staff, ch)).body.data.map((m: { body: string }) => m.body)).toEqual(["Secret for you"]);
  });
});
