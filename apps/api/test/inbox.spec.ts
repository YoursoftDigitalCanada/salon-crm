// Phase 10 Inbox (PLAN.md §2J "unified two-way client conversations … assign/close/snooze, quick replies", §2K "STOP
// keyword opt-out"; review log #49): what clients send by text, Telegram or Viber lands in one conversation per address,
// matched to the client; the team replies from it through the same channel; STOP and START change marketing consent.
import { createHmac, randomInt } from "node:crypto";
import { twilioSignature } from "@salon/channels";
import { type Salon, salonIn } from "./booking-fixtures";
import { call, type Harness, joinAs, openHarness } from "./support";
import { InboxService } from "../src/modules/messaging/inbox.service";
import { NotifyService } from "../src/modules/messaging/notify.service";

let h: Harness;
let inbox: InboxService;
let notify: NotifyService;
beforeAll(async () => {
  h = await openHarness();
  inbox = h.app.get(InboxService);
  notify = h.app.get(NotifyService);
});
afterAll(() => h.close());

const q = async (sql: string, params: unknown[] = []) => (await h.owner.query(sql, params)).rows;
type Calls = { data: { provider: string; method: string; account: string; body: Record<string, string> }[] };
const sent = async (provider: string, account: string) => ((await call(h, "GET", `/dev/channels?provider=${provider}&account=${encodeURIComponent(account)}`)).body as Calls).data;
const AUTH = "0123456789abcdef0123456789abcdef";
let n = 0;
const phone = () => `+1416${String(randomInt(1_000_000, 9_999_999))}`;
const chat = () => String(randomInt(100_000_000, 999_999_999) + ++n);

async function client(s: Salon, body: Record<string, unknown>) {
  const r = await call(h, "POST", "/clients", { token: s.token, body: { firstName: "Maya", lastName: "Patel", ...body } });
  if (r.status !== 201) throw new Error(`client: ${r.status} ${JSON.stringify(r.body)}`);
  return r.body.id as string;
}

/** A Telegram bot for the salon; returns a function that posts a client's message as Telegram does. */
async function telegram(s: Salon) {
  const bot = String(randomInt(10_000_000, 99_999_999));
  expect((await call(h, "PUT", "/channels/telegram", { token: s.token, body: { channel: "telegram", botToken: `${bot}:AAH4kq2Zx_9fJ-3vYpQrL8sTn0wEbCdUi` } })).status).toBe(200);
  const secret = (await sent("telegram", bot)).find((c) => c.method === "setWebhook")!.body.secret_token!;
  let update = 0;
  const say = (chatId: string, text: string, updateId = ++update, first = "Asha") =>
    call(h, "POST", `/hooks/telegram/${s.tenantId}`, {
      origin: null,
      headers: { "x-telegram-bot-api-secret-token": secret },
      body: { update_id: updateId, message: { message_id: updateId, text, chat: { id: Number(chatId), type: "private" }, from: { id: Number(chatId), first_name: first } } },
    });
  return { bot, say };
}

/** The salon's Twilio number; returns a function that posts an incoming text as Twilio does (signed). */
async function twilio(s: Salon) {
  const sid = `AC${createHmac("md5", String(Math.random())).digest("hex")}`;
  expect((await call(h, "PUT", "/channels/sms", { token: s.token, body: { channel: "sms", provider: "twilio", accountSid: sid, authToken: AUTH, from: "+16475550123" } })).status).toBe(200);
  const url = `http://api.test/api/v1/hooks/sms/${s.tenantId}`;
  return (params: Record<string, string>, key = AUTH) =>
    h.app.inject({
      method: "POST",
      url: `/api/v1/hooks/sms/${s.tenantId}`,
      headers: { "content-type": "application/x-www-form-urlencoded", "x-twilio-signature": twilioSignature(key, url, params) },
      payload: new URLSearchParams(params).toString(),
    });
}

/** Sends what's waiting in the log now, and waits for any the queue's worker took first (it holds the row). */
async function flush(s: Salon) {
  for (let i = 0; i < 100; i++) {
    for (const r of await q("SELECT id FROM notification_log WHERE tenant_id = $1 AND event = 'inbox_reply' AND status = 'queued'", [s.tenantId])) await notify.attempt(s.tenantId, r.id);
    if (!(await q("SELECT 1 FROM messages WHERE tenant_id = $1 AND direction = 'outbound' AND status = 'queued'", [s.tenantId])).length) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error("replies still queued");
}
const list = (s: Salon, query = "") => call(h, "GET", `/inbox${query}`, { token: s.token }).then((r) => r.body);
const thread = (s: Salon, id: string) => call(h, "GET", `/inbox/${id}/messages`, { token: s.token }).then((r) => r.body.data as { direction: string; body: string; status: string; by: string | null }[]);

describe("inbox", () => {
  it("a Telegram message from someone new opens a conversation once; linked to a client, the chat becomes theirs; the reply goes back by Telegram", async () => {
    const s = await salonIn(h);
    const { bot, say } = await telegram(s);
    const id = chat();
    expect((await say(id, "Hi, can I come Friday?", 7)).status).toBe(200);
    expect((await say(id, "Hi, can I come Friday?", 7)).status).toBe(200); // Telegram sent it again
    const l = await list(s);
    expect(l.data).toHaveLength(1);
    expect(l.data[0]).toEqual(expect.objectContaining({ channel: "telegram", address: id, name: "Asha", client: null, status: "open", unread: 1, last: expect.objectContaining({ body: "Hi, can I come Friday?", direction: "inbound" }) }));
    expect(l.counts).toEqual(expect.objectContaining({ open: 1, unread: 1 }));
    const conv = l.data[0].id as string;
    expect((await call(h, "GET", `/inbox/${conv}`, { token: s.token })).body.unread).toBe(0);
    expect((await list(s)).counts.unread).toBe(0);

    // Linked to a client: the chat is theirs from now on (booking messages go there too).
    const maya = await client(s, {});
    const linked = await call(h, "PATCH", `/inbox/${conv}`, { token: s.token, body: { clientId: maya } });
    expect(linked.body).toEqual(expect.objectContaining({ name: "Maya Patel", client: { id: maya, name: "Maya Patel" } }));
    expect((await q("SELECT telegram_chat_id FROM clients WHERE id = $1", [maya]))[0].telegram_chat_id).toBe(id);
    const other = await client(s, { firstName: "Ben" });
    expect((await call(h, "PATCH", `/inbox/${conv}`, { token: s.token, body: { clientId: other } })).status).toBe(409);
    expect((await call(h, "PATCH", `/inbox/${conv}`, { token: s.token, body: { clientId: maya, status: "closed" } })).status).toBe(400);

    // The reply: a message of its own, sent by the bot.
    const r = await call(h, "POST", `/inbox/${conv}/messages`, { token: s.token, body: { body: "Yes! Friday at 3 <works>?" } });
    expect(r.status).toBe(201);
    await flush(s);
    const msgs = await thread(s, conv);
    expect(msgs.map((m) => [m.direction, m.body, m.status])).toEqual([
      ["inbound", "Hi, can I come Friday?", "received"],
      ["outbound", "Yes! Friday at 3 <works>?", "sent"],
    ]);
    expect(msgs[1]!.by).toBeTruthy();
    const out = (await sent("telegram", bot)).filter((c) => c.method === "sendMessage" && String(c.body.chat_id) === id);
    expect(out.map((c) => c.body.text)).toEqual(["Yes! Friday at 3 &lt;works&gt;?"]);
    // Their next message lands in the same conversation, now theirs.
    await say(id, "Great, thanks");
    expect((await list(s)).data).toEqual([expect.objectContaining({ id: conv, client: { id: maya, name: "Maya Patel" }, unread: 1 })]);

    // Bot disconnected: no reply, and what arrives is dropped.
    await call(h, "DELETE", "/channels/telegram", { token: s.token });
    const off = await call(h, "POST", `/inbox/${conv}/messages`, { token: s.token, body: { body: "Hello?" } });
    expect(off.status).toBe(400);
    expect(off.body.error.fields.body[0]).toMatch(/Telegram isn't connected/);
  });

  it("texts come in signed by Twilio, matched to the client by number; STOP unsubscribes and START opts in again, without a second answer", async () => {
    const s = await salonIn(h);
    const text = await twilio(s);
    const mobile = phone();
    const maya = await client(s, { phone: mobile, optInSms: true, optInMarketing: true });
    const r = await text({ From: mobile, To: "+16475550123", Body: "Running 5 min late!", MessageSid: "SM1" });
    expect(r.statusCode).toBe(200);
    expect(r.headers["content-type"]).toMatch(/text\/xml/);
    expect(r.body).toBe('<?xml version="1.0" encoding="UTF-8"?><Response></Response>');
    expect((await text({ From: mobile, Body: "forged", MessageSid: "SM2" }, "f".repeat(32))).statusCode).toBe(401);
    // A status callback (no text) is acknowledged and dropped.
    expect((await text({ MessageSid: "SM9", MessageStatus: "delivered" })).statusCode).toBe(200);
    const l = await list(s);
    expect(l.data).toEqual([expect.objectContaining({ channel: "sms", address: mobile, client: { id: maya, name: "Maya Patel" }, unread: 1 })]);
    const conv = l.data[0].id as string;

    await text({ From: mobile, Body: " Stop. ", MessageSid: "SM3" });
    const c = (await q("SELECT opt_in_sms, opt_in_marketing, marketing_unsubscribed_at FROM clients WHERE id = $1", [maya]))[0];
    expect([c.opt_in_sms, c.opt_in_marketing, c.marketing_unsubscribed_at !== null]).toEqual([false, false, true]);
    // Recorded as the client's own (a withdrawal keeps no wording; their words are in the conversation).
    const rec = await q("SELECT channel, granted, source FROM marketing_consents WHERE client_id = $1 AND source = 'keyword' ORDER BY channel", [maya]);
    expect(rec).toEqual([
      { channel: "marketing", granted: false, source: "keyword" },
      { channel: "sms", granted: false, source: "keyword" },
    ]);
    // Twilio answers STOP itself: nothing from us.
    expect((await thread(s, conv)).filter((m) => m.direction === "outbound")).toEqual([]);

    await text({ From: mobile, Body: "START", MessageSid: "SM4" });
    expect((await q("SELECT opt_in_sms FROM clients WHERE id = $1", [maya]))[0].opt_in_sms).toBe(true);
    expect((await q("SELECT wording FROM marketing_consents WHERE client_id = $1 AND source = 'keyword' AND granted", [maya]))).toEqual([{ wording: "START" }]);
    // A word inside a sentence is just a message.
    await text({ From: mobile, Body: "please don't stop the reminders", MessageSid: "SM5" });
    expect((await q("SELECT opt_in_sms FROM clients WHERE id = $1", [maya]))[0].opt_in_sms).toBe(true);
    expect((await q("SELECT action FROM audit_logs WHERE entity_id = $1 AND action LIKE 'client.%' ORDER BY created_at", [maya])).map((x) => x.action)).toEqual(
      expect.arrayContaining(["client.unsubscribe", "client.opt_in"]),
    );

    // A number nobody has: a conversation with no client, and STOP changes nobody.
    const stranger = phone();
    await text({ From: stranger, Body: "STOP", MessageSid: "SM6" });
    expect((await list(s, "?q=" + encodeURIComponent(stranger))).data).toEqual([expect.objectContaining({ client: null, name: stranger })]);
  });

  it("on Viber, STOP from a known client unsubscribes them and the bot says so", async () => {
    const s = await salonIn(h);
    const token = `4a5b${randomInt(1e9, 9e9)}-0d1c2b3a4f5e6d7c-8b9a0f1e2d3c4b5a`;
    await call(h, "PUT", "/channels/viber", { token: s.token, body: { channel: "viber", authToken: token } });
    const user = `vb${randomInt(1e6, 9e6)}==`;
    const maya = await client(s, { optInMarketing: true });
    await q("UPDATE clients SET viber_user_id = $2 WHERE id = $1", [maya, user]);
    const body = JSON.stringify({ event: "message", message_token: 5001, sender: { id: user, name: "Maya" }, message: { type: "text", text: "STOP" } });
    const r = await h.app.inject({ method: "POST", url: `/api/v1/hooks/viber/${s.tenantId}`, headers: { "content-type": "application/json", "x-viber-content-signature": createHmac("sha256", token).update(body).digest("hex") }, payload: body });
    expect(r.statusCode).toBe(200);
    expect((await q("SELECT opt_in_marketing FROM clients WHERE id = $1", [maya]))[0].opt_in_marketing).toBe(false);
    const conv = (await list(s)).data[0].id as string;
    await flush(s);
    const msgs = await thread(s, conv);
    expect(msgs.map((m) => [m.direction, m.body, m.status, m.by])).toEqual([
      ["inbound", "STOP", "received", null],
      ["outbound", expect.stringMatching(/^You won't get offers from .+ any more\. Send START to get them again\.$/), "sent", null],
    ]);
  });

  it("assigns, snoozes until a time (a message or the time opens it again), closes; filters; another salon's is not found", async () => {
    const s = await salonIn(h);
    const { say } = await telegram(s);
    const a = chat();
    const b = chat();
    await say(a, "Do you do balayage?", undefined, "Asha");
    await say(b, "Parking nearby?", undefined, "Ben");
    const [convB, convA] = (await list(s)).data.map((c: { id: string }) => c.id);
    const desk = await joinAs(h, s.token, "receptionist");
    const deskId = (await q("SELECT id FROM users WHERE email = $1", [desk.email]))[0].id;
    // The front desk works the Inbox; a stylist (no inbox.use) doesn't.
    expect((await call(h, "GET", "/inbox", { token: desk.token })).status).toBe(200);
    const stylist = await joinAs(h, s.token, "staff");
    expect((await call(h, "GET", "/inbox", { token: stylist.token })).status).toBe(403);

    expect((await call(h, "PATCH", `/inbox/${convA}`, { token: s.token, body: { assigneeUserId: deskId } })).body.assignee).toEqual(expect.objectContaining({ id: deskId }));
    const outsider = await salonIn(h);
    const outsiderId = (await q("SELECT user_id FROM memberships WHERE tenant_id = $1", [outsider.tenantId]))[0].user_id;
    expect((await call(h, "PATCH", `/inbox/${convB}`, { token: s.token, body: { assigneeUserId: outsiderId } })).status).toBe(400);
    // Who it can go to: the members with the Inbox (owner and front desk), not the stylist; asked for by the desk too.
    const stylistId = (await q("SELECT id FROM users WHERE email = $1", [stylist.email]))[0].id;
    const team = (await call(h, "GET", "/inbox/team", { token: desk.token })).body.data as { id: string; isYou: boolean }[];
    expect(team.map((m) => m.id)).toContain(deskId);
    expect(team.find((m) => m.id === deskId)?.isYou).toBe(true);
    expect(team.map((m) => m.id)).not.toContain(stylistId);
    expect(team).toHaveLength(2);
    expect((await call(h, "PATCH", `/inbox/${convB}`, { token: s.token, body: { assigneeUserId: stylistId } })).status).toBe(400);
    expect((await list(s, "?assigned=me")).data).toEqual([]);
    expect((await call(h, "GET", "/inbox?assigned=me", { token: desk.token })).body.data.map((c: { id: string }) => c.id)).toEqual([convA]);
    expect((await list(s, "?assigned=unassigned")).data.map((c: { id: string }) => c.id)).toEqual([convB]);
    expect((await list(s, "?q=balayage")).data.map((c: { id: string }) => c.id)).toEqual([convA]);

    const now = Date.now();
    expect((await call(h, "PATCH", `/inbox/${convA}`, { token: s.token, body: { snoozedUntil: new Date(now - 1000).toISOString() } })).status).toBe(400);
    expect((await call(h, "PATCH", `/inbox/${convA}`, { token: s.token, body: { snoozedUntil: new Date(now + 31 * 86_400_000).toISOString() } })).status).toBe(400);
    const until = new Date(now + 3_600_000).toISOString();
    expect((await call(h, "PATCH", `/inbox/${convA}`, { token: s.token, body: { snoozedUntil: until } })).body).toEqual(expect.objectContaining({ status: "snoozed", snoozedUntil: until }));
    expect((await list(s)).data.map((c: { id: string }) => c.id)).toEqual([convB]);
    expect((await list(s, "?status=snoozed")).data.map((c: { id: string }) => c.id)).toEqual([convA]);
    await inbox.wake(now);
    expect((await list(s, "?status=snoozed")).data).toHaveLength(1);
    await inbox.wake(now + 2 * 3_600_000);
    expect((await list(s)).data.map((c: { status: string }) => c.status)).toEqual(["open", "open"]);

    expect((await call(h, "PATCH", `/inbox/${convB}`, { token: s.token, body: { status: "closed" } })).body.status).toBe("closed");
    await call(h, "PATCH", `/inbox/${convA}`, { token: s.token, body: { snoozedUntil: until } });
    // A new message opens either again.
    await say(b, "Also, do you take cards?", undefined, "Ben");
    await say(a, "Never mind, booked online", undefined, "Asha");
    expect((await list(s)).data.map((c: { id: string; status: string }) => [c.id, c.status])).toEqual([
      [convA, "open"],
      [convB, "open"],
    ]);
    expect((await q("SELECT action FROM audit_logs WHERE entity_id = $1 ORDER BY created_at", [convA])).map((x) => x.action)).toEqual(["conversation.assign", "conversation.snooze", "conversation.snooze"]);

    expect((await call(h, "GET", `/inbox/${convA}`, { token: outsider.token })).status).toBe(404);
    expect((await call(h, "GET", "/inbox", { token: outsider.token })).body.data).toEqual([]);
  });

  it("starts a conversation from a client's number; quick replies are the team's own", async () => {
    const s = await salonIn(h);
    await twilio(s);
    const mobile = phone();
    const maya = await client(s, { phone: mobile });
    const none = await client(s, { firstName: "Ben" });
    expect((await call(h, "POST", "/inbox", { token: s.token, body: { clientId: none, channel: "sms" } })).body.error.fields.channel[0]).toBe("This client has no mobile number");
    expect((await call(h, "POST", "/inbox", { token: s.token, body: { clientId: maya, channel: "telegram" } })).status).toBe(400);
    const started = await call(h, "POST", "/inbox", { token: s.token, body: { clientId: maya, channel: "sms" } });
    expect(started.status).toBe(201);
    expect(started.body).toEqual(expect.objectContaining({ channel: "sms", address: mobile, client: { id: maya, name: "Maya Patel" } }));
    // Again: the same one.
    expect((await call(h, "POST", "/inbox", { token: s.token, body: { clientId: maya, channel: "sms" } })).body.id).toBe(started.body.id);
    await call(h, "POST", `/inbox/${started.body.id}/messages`, { token: s.token, body: { body: "Your colour is ready to book" } });
    await flush(s);
    expect((await thread(s, started.body.id)).map((m) => m.status)).toEqual(["sent"]);
    expect((await q("SELECT recipient, event FROM notification_log WHERE tenant_id = $1 AND event = 'inbox_reply'", [s.tenantId]))).toEqual([{ recipient: mobile, event: "inbox_reply" }]);

    const qr = await call(h, "POST", "/inbox/quick-replies", { token: s.token, body: { title: "Hours", body: "We're open 9 to 7, Tuesday to Saturday." } });
    expect(qr.status).toBe(201);
    expect((await call(h, "POST", "/inbox/quick-replies", { token: s.token, body: { title: "", body: "x" } })).status).toBe(400);
    await call(h, "PUT", `/inbox/quick-replies/${qr.body.id}`, { token: s.token, body: { title: "Opening hours", body: "We're open 9 to 7." } });
    expect((await call(h, "GET", "/inbox/quick-replies", { token: s.token })).body.data).toEqual([{ id: qr.body.id, title: "Opening hours", body: "We're open 9 to 7." }]);
    const other = await salonIn(h);
    expect((await call(h, "DELETE", `/inbox/quick-replies/${qr.body.id}`, { token: other.token })).status).toBe(404);
    expect((await call(h, "DELETE", `/inbox/quick-replies/${qr.body.id}`, { token: s.token })).status).toBe(200);
    expect((await call(h, "GET", "/inbox/quick-replies", { token: s.token })).body.data).toEqual([]);
  });
});
