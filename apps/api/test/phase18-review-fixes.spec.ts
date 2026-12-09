// Phase 18 review fixes, API side:
// 1. a client email through the salon's own SMTP server is sent outside the notification log row's transaction (the row
//    is claimed, committed, the email sent, the outcome recorded in a fresh transaction), with one deadline for the whole
//    SMTP send (SMTP_SEND_DEADLINE_MS): a slow server never gets the email twice, the row ends sent or failed, and a
//    claim left by a stopped process ends failed ("may or may not have arrived") instead of being sent again;
// 2. a call keeps the Twilio account it is on (calls.own_account), and a number can't be removed while a call on it is
//    going (409 VOICE_NUMBER_IN_USE);
// 3. the routes that check a salon's provider keys are limited to 10 an hour per salon;
// 4. the online booking's confirmation email follows the owner's messaging rules (main switch, day schedule);
// 5. a WhatsApp-through-Twilio settings change never writes the keys back onto an account a disconnect let go.
import { createServer, type Server, type Socket } from "node:net";
import { randomInt, randomBytes, randomUUID } from "node:crypto";
import { withTenant } from "@salon/db";
import { MESSAGING_RULES_DEFAULTS, type MessagingRules } from "@salon/shared";
import { MailService } from "../src/modules/mail/mail.service";
import { type EmailSenderConfig, senderTransport, type SenderTransport } from "../src/modules/mail/sender";
import { NotifyService, SEND_LEASE_MS, UNRECORDED_SEND } from "../src/modules/messaging/notify.service";
import { at, nextWeekday, type Salon, salonIn } from "./booking-fixtures";
import { call, freshIp, type Harness, openHarness, waitForMail } from "./support";

let h: Harness;
let notify: NotifyService;
let mail: MailService;
let realTransport: SenderTransport;
const DEADLINE_MS = 1500;
beforeAll(async () => {
  // A short deadline for the whole SMTP send, so a slow server's tens of seconds are cut short in the test.
  h = await openHarness({ SMTP_SEND_DEADLINE_MS: String(DEADLINE_MS) });
  notify = h.app.get(NotifyService);
  mail = h.app.get(MailService);
  realTransport = mail.transport;
});
afterEach(() => {
  (mail as unknown as { transport: SenderTransport }).transport = realTransport;
});
afterAll(() => h.close());

const q = async (sql: string, params: unknown[] = []) => (await h.owner.query(sql, params)).rows;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(f: () => Promise<T>, ok: (v: T) => boolean, ms = 5000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await f();
    if (ok(v) || Date.now() > end) return v;
    await sleep(20);
  }
}
const mailsTo = async (to: string) => (await call(h, "GET", `/dev/mail?to=${encodeURIComponent(to)}`)).body.data as { kind: string; sender?: { via: string } }[];

/* ------------------------------------------------------------------ 1. email outside the transaction */

/**
 * A stand-in SMTP server (plain text, AUTH PLAIN). `delay(step)` is how long it waits before answering each step
 * (greeting, EHLO, AUTH, MAIL, RCPT, DATA, the message's end, QUIT). It counts the messages it was handed.
 */
async function smtpServer(delay: (step: string) => number) {
  const got = { messages: 0, connections: 0 };
  const sockets = new Set<Socket>();
  const srv: Server = createServer((s) => {
    got.connections++;
    sockets.add(s);
    s.on("close", () => sockets.delete(s));
    s.on("error", () => undefined);
    const say = (step: string, line: string) => {
      const t = setTimeout(() => !s.destroyed && s.write(line), delay(step));
      s.once("close", () => clearTimeout(t));
    };
    say("greeting", "220 stand-in ESMTP\r\n");
    let inData = false;
    let buf = "";
    s.on("data", (d) => {
      buf += d.toString();
      if (inData) {
        if (!buf.includes("\r\n.\r\n")) return;
        inData = false;
        buf = "";
        got.messages++;
        say("end", "250 queued\r\n");
        return;
      }
      let i: number;
      while ((i = buf.indexOf("\r\n")) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 2);
        if (/^EHLO/i.test(line)) say("ehlo", "250-stand-in\r\n250 AUTH PLAIN LOGIN\r\n");
        else if (/^AUTH/i.test(line)) say("auth", "235 ok\r\n");
        else if (/^MAIL/i.test(line)) say("mail", "250 ok\r\n");
        else if (/^RCPT/i.test(line)) say("rcpt", "250 ok\r\n");
        else if (/^DATA/i.test(line)) {
          inData = true;
          say("data", "354 go on\r\n");
          if (buf.includes("\r\n.\r\n")) s.emit("data", Buffer.alloc(0));
          return;
        } else if (/^QUIT/i.test(line)) s.end("221 bye\r\n");
        else say("other", "250 ok\r\n");
      }
    });
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const port = (srv.address() as { port: number }).port;
  return {
    got,
    port,
    close: async () => {
      for (const s of sockets) s.destroy();
      await new Promise((r) => srv.close(r));
    },
  };
}

/**
 * The salon's sender, as saved through Settings (CHANNELS_MODE=fake checks it), then sent for real through nodemailer to
 * the stand-in on this machine (its address and port, plain text: the stand-in has no TLS) with the harness's deadline.
 */
function liveTo(port: number) {
  const live = senderTransport({ fake: false, redis: h.redis, fetch: () => Promise.reject(new Error("no network")), resolve: async () => "127.0.0.1", deadlineMs: h.env.SMTP_SEND_DEADLINE_MS });
  const t: SenderTransport = {
    check: (cfg) => realTransport.check(cfg),
    send: (cfg, m, key) => live.send({ ...cfg, port, security: "none" as unknown as "tls" } as EmailSenderConfig, m, key),
  };
  (mail as unknown as { transport: SenderTransport }).transport = t;
}

async function senderSalon() {
  const s = await salonIn(h);
  const fromEmail = `desk-${randomUUID().slice(0, 8)}@salon.test`;
  const r = await call(h, "PUT", "/channels/email", {
    token: s.token,
    body: { provider: "smtp", host: "smtp.mailhost.test", port: 587, security: "starttls", user: "salon-user", password: "Sm7p-Pa55word-Secret!", fromName: "Studio Nova", fromEmail },
  });
  expect(r.status).toBe(200);
  const c = await call(h, "POST", "/clients", { token: s.token, body: { firstName: "Mira", lastName: "Shah", email: `mira-${randomUUID().slice(0, 8)}@example.org` } });
  expect(c.status).toBe(201);
  const to = c.body.email as string;
  const id = (await withTenant(h.prisma, s.tenantId, (tx) =>
    notify.add(tx, s.tenantId, { event: "booking_confirmed", channel: "email", recipient: to, dedupeKey: `t:${randomUUID()}`, subject: "See you soon", body: "Your visit is booked.", clientId: c.body.id }),
  ))!;
  return { s, to, id };
}
const logRow = async (id: string) =>
  (await q("SELECT status, error, attempts, provider_id, next_attempt_at FROM notification_log WHERE id = $1", [id]))[0] as { status: string; error: string | null; attempts: number; provider_id: string | null; next_attempt_at: Date | null };
/** What a restart's resume() does for a waiting row: is it waiting, and one try at it. */
async function resumeLike(tenantId: string, id: string) {
  const waiting = (await q("SELECT id FROM notification_log WHERE id = $1 AND status = 'queued'", [id])).length > 0;
  return { waiting, outcome: waiting ? await notify.attempt(tenantId, id) : null };
}

describe("1. a client email through a slow SMTP server", () => {
  it("slow at every step (tens of seconds in all): given up at the deadline before the message went, sent once through the platform; never again", async () => {
    // Each answer 4 s late: 8 steps, 32 s in all; the deadline (1.5 s) cuts it at the greeting.
    const srv = await smtpServer(() => 4_000);
    liveTo(srv.port);
    const { s, to, id } = await senderSalon();
    const started = Date.now();
    const o = await notify.attempt(s.tenantId, id);
    const took = Date.now() - started;
    expect(took).toBeLessThan(DEADLINE_MS + 5_000);
    expect(o).toMatchObject({ status: "sent" });
    expect(srv.got.messages).toBe(0);
    // Exactly one delivery: the platform's sender stood in (the salon's server never took it).
    const got = await mailsTo(to);
    expect(got).toHaveLength(1);
    expect(got[0]!.sender).toMatchObject({ via: "platform" });
    expect(await logRow(id)).toMatchObject({ status: "sent", provider_id: null, attempts: 1 });
    // A restart's resume or another job: nothing left to send.
    expect(await resumeLike(s.tenantId, id)).toEqual({ waiting: false, outcome: null });
    expect(await notify.attempt(s.tenantId, id)).toBeNull();
    await sleep(300);
    expect(await mailsTo(to)).toHaveLength(1);
    await srv.close();
  });

  it("slow after the message was handed over: no transaction held while sending, one delivery, failed as 'may have arrived', never sent again", async () => {
    // Quick until the message's end, then 30 s before the server confirms it.
    const srv = await smtpServer((step) => (step === "end" ? 30_000 : 0));
    liveTo(srv.port);
    const { s, to, id } = await senderSalon();
    const sending = notify.attempt(s.tenantId, id);
    await until(async () => srv.got.messages, (n) => n === 1);
    expect(srv.got.messages).toBe(1);
    // While it is being sent: the row is claimed and committed (queued, provider_id sending:…), and not locked.
    const claimed = await logRow(id);
    expect(claimed).toMatchObject({ status: "queued", attempts: 1 });
    expect(claimed.provider_id).toMatch(/^sending:[0-9a-f-]{36}$/);
    await h.owner.query("BEGIN");
    try {
      const locked = await h.owner.query("SELECT id FROM notification_log WHERE id = $1 FOR UPDATE NOWAIT", [id]);
      expect(locked.rows).toHaveLength(1);
    } finally {
      await h.owner.query("ROLLBACK");
    }
    // Another job (or resume() after a restart) at that moment: it waits for the claim, sends nothing.
    expect(await resumeLike(s.tenantId, id)).toEqual({ waiting: true, outcome: null });
    const o = await sending;
    expect(o).toMatchObject({ status: "failed" });
    expect(o!.error).toMatch(/may or may not have arrived/);
    // Exactly one delivery (the stand-in got it once); no platform copy.
    expect(srv.got.messages).toBe(1);
    expect(await mailsTo(to)).toHaveLength(0);
    expect(await logRow(id)).toMatchObject({ status: "failed", provider_id: null, attempts: 1, next_attempt_at: null });
    expect(await resumeLike(s.tenantId, id)).toEqual({ waiting: false, outcome: null });
    await sleep(300);
    expect(srv.got.messages).toBe(1);
    await srv.close();
  });

  it("a claim whose outcome was never recorded (the process stopped after sending): not sent again; once the claim runs out, failed as 'may have arrived'", async () => {
    const srv = await smtpServer(() => 0);
    liveTo(srv.port);
    const { s, to, id } = await senderSalon();
    // The send works, then recording its outcome fails (as if the process stopped there).
    const record = jest.spyOn(notify as unknown as { record: (...a: unknown[]) => Promise<unknown> }, "record").mockRejectedValueOnce(new Error("stopped"));
    await expect(notify.attempt(s.tenantId, id)).rejects.toThrow("stopped");
    record.mockRestore();
    expect(srv.got.messages).toBe(1);
    const left = await logRow(id);
    expect(left.status).toBe("queued");
    expect(left.provider_id).toMatch(/^sending:/);
    // Restarted at once: still claimed, nothing sent.
    expect(await resumeLike(s.tenantId, id)).toEqual({ waiting: true, outcome: null });
    expect(srv.got.messages).toBe(1);
    // Later than the claim holds: it ends failed with the reason, still not sent again.
    await h.owner.query("BEGIN");
    await h.owner.query("SET LOCAL session_replication_role = replica");
    await h.owner.query("UPDATE notification_log SET updated_at = now() - make_interval(secs => $2) WHERE id = $1", [id, SEND_LEASE_MS / 1000 + 60]);
    await h.owner.query("COMMIT");
    const o = await resumeLike(s.tenantId, id);
    expect(o).toMatchObject({ waiting: true, outcome: { status: "failed", error: UNRECORDED_SEND } });
    expect(await logRow(id)).toMatchObject({ status: "failed", provider_id: null, attempts: 1 });
    expect(srv.got.messages).toBe(1);
    // The one send (the dev mailbox keeps a copy of what the salon's sender sent).
    expect(await mailsTo(to)).toHaveLength(1);
    // Sent again by hand: allowed (once), as any failed message.
    expect(await notify.attempt(s.tenantId, id, { byHand: true })).toMatchObject({ status: "sent" });
    expect(srv.got.messages).toBe(2);
    await srv.close();
  });

  it("the messaging rules still decide before the claim: switched off, nothing is claimed or sent", async () => {
    const srv = await smtpServer(() => 0);
    liveTo(srv.port);
    const { s, to, id } = await senderSalon();
    expect((await call(h, "PUT", "/messaging/rules", { token: s.token, body: { ...MESSAGING_RULES_DEFAULTS, automatedOn: false } })).status).toBe(200);
    const o = await notify.attempt(s.tenantId, id);
    expect(o).toMatchObject({ status: "failed", error: "Not sent: automated messages are turned off (Settings → Messaging rules)" });
    expect(await logRow(id)).toMatchObject({ status: "failed", provider_id: null });
    expect(srv.got.connections).toBe(0);
    expect(await mailsTo(to)).toHaveLength(0);
    await srv.close();
  });
});

/* ------------------------------------------------------------------ 2. a call keeps its account; no removing a busy number */

const SID = () => `AC${randomBytes(16).toString("hex")}`;
const TOKEN = "0123456789abcdef0123456789abcdef";
let nn = 0;
const uniqueNumber = (): string => {
  const e = `+1437${randomInt(100_000, 999_999)}${++nn % 10}`;
  return e.endsWith("9999") ? uniqueNumber() : e;
};
async function voiceSalon() {
  const s = await salonIn(h);
  const agentId = (await q("INSERT INTO agents (tenant_id, name, status) VALUES ($1, 'Maya', 'live') RETURNING id", [s.tenantId]))[0].id as string;
  expect((await call(h, "PUT", "/channels/voice", { token: s.token, body: { accountSid: SID(), authToken: TOKEN } })).status).toBe(200);
  const e164 = uniqueNumber();
  const added = await call(h, "POST", "/phone-numbers", { token: s.token, body: { e164, agentId } });
  expect(added.status).toBe(201);
  return { ...s, agentId, e164, numberId: added.body.id as string };
}
const removeNumber = (s: { token: string }, id: string) => call(h, "DELETE", `/phone-numbers/${id}`, { token: s.token });

describe("2. a call on the salon's own number", () => {
  it("the owner's test call is kept on the salon's account; the number can't be removed while it rings; after it ends it can, and the call keeps its account", async () => {
    const s = await voiceSalon();
    const r = await call(h, "POST", "/channels/voice/test-call", { token: s.token, body: { to: "+14165550142", numberId: s.numberId } });
    expect(r.status).toBe(202);
    expect((await q("SELECT own_account, status FROM calls WHERE id = $1", [r.body.callId]))[0]).toEqual({ own_account: true, status: "ringing" });
    const refused = await removeNumber(s, s.numberId);
    expect([refused.status, refused.body.error.code]).toEqual([409, "VOICE_NUMBER_IN_USE"]);
    expect(await q("SELECT id FROM phone_numbers WHERE id = $1", [s.numberId])).toHaveLength(1);
    expect(await q("SELECT id FROM audit_logs WHERE tenant_id = $1 AND action = 'phone_number.remove'", [s.tenantId])).toEqual([]);
    // In progress: still refused.
    await q("UPDATE calls SET status = 'in_progress' WHERE id = $1", [r.body.callId]);
    expect((await removeNumber(s, s.numberId)).status).toBe(409);
    // Ended: removed; the call keeps its account (its number gone).
    await q("UPDATE calls SET status = 'completed', ended_at = now() WHERE id = $1", [r.body.callId]);
    expect((await removeNumber(s, s.numberId)).status).toBe(200);
    expect((await q("SELECT own_account, phone_number_id FROM calls WHERE id = $1", [r.body.callId]))[0]).toEqual({ own_account: true, phone_number_id: null });
  });

  it("an outbound call being dialled or in progress on the number holds it too; a call stuck past the sweep's 4 hours doesn't", async () => {
    const s = await voiceSalon();
    const client = (await q("INSERT INTO clients (tenant_id, first_name, phone_e164) VALUES ($1, 'Ann', $2) RETURNING id", [s.tenantId, uniqueNumber()]))[0].id as string;
    const callId = (
      await q(
        "INSERT INTO calls (tenant_id, phone_number_id, own_account, direction, from_e164, to_e164, provider, status) VALUES ($1, $2, true, 'outbound', $3, '+14165550143', 'twilio', 'completed') RETURNING id",
        [s.tenantId, s.numberId, s.e164],
      )
    )[0].id as string;
    const outId = (await q("INSERT INTO outbound_calls (tenant_id, client_id, reason, scheduled_at, status, call_id) VALUES ($1, $2, 'REMINDER', now(), 'dialing', $3) RETURNING id", [s.tenantId, client, callId]))[0].id as string;
    expect((await removeNumber(s, s.numberId)).body.error.code).toBe("VOICE_NUMBER_IN_USE");
    await q("UPDATE outbound_calls SET status = 'in_progress' WHERE id = $1", [outId]);
    expect((await removeNumber(s, s.numberId)).body.error.code).toBe("VOICE_NUMBER_IN_USE");
    // Stuck for longer than the dialler's sweep waits (it settles such rows): it no longer holds the number.
    await h.owner.query("BEGIN");
    await h.owner.query("SET LOCAL session_replication_role = replica");
    await h.owner.query("UPDATE outbound_calls SET updated_at = now() - interval '5 hours' WHERE id = $1", [outId]);
    await h.owner.query("COMMIT");
    expect((await removeNumber(s, s.numberId)).status).toBe(200);
  });

  it("another salon's busy call doesn't hold this salon's number", async () => {
    const a = await voiceSalon();
    const b = await voiceSalon();
    await q("INSERT INTO calls (tenant_id, phone_number_id, own_account, direction, from_e164, to_e164, provider, status) VALUES ($1, $2, true, 'outbound', $3, '+14165550144', 'twilio', 'ringing')", [b.tenantId, b.numberId, b.e164]);
    expect((await removeNumber(a, a.numberId)).status).toBe(200);
    expect((await removeNumber(b, b.numberId)).status).toBe(409);
  });
});

/* ------------------------------------------------------------------ 3. limits on the routes that check provider keys */

describe("3. the routes that check a salon's provider keys: 10 an hour per salon", () => {
  const routes: Array<{ name: string; method: "PUT" | "POST"; url: string; body: unknown }> = [
    { name: "email-sender", method: "PUT", url: "/channels/email", body: { provider: "smtp", host: "localhost" } },
    { name: "email-sender-test", method: "POST", url: "/channels/email/test", body: {} },
    { name: "voice-account", method: "PUT", url: "/channels/voice", body: { accountSid: "nope" } },
    { name: "wa-twilio-connect", method: "PUT", url: "/whatsapp/twilio", body: { accountSid: "nope" } },
    { name: "wa-own-app", method: "POST", url: "/whatsapp/own-app", body: { appId: "abc" } },
  ];
  for (const r of routes)
    it(`${r.method} ${r.url}: the 11th in an hour is 429 with Retry-After; another salon has its own`, async () => {
      const s = await salonIn(h);
      for (let i = 0; i < 10; i++) {
        const ok = await call(h, r.method, r.url, { token: s.token, body: r.body });
        expect([i, ok.status]).toEqual([i, expect.any(Number)]);
        expect(ok.status).not.toBe(429);
      }
      const over = await call(h, r.method, r.url, { token: s.token, body: r.body });
      expect(over.status).toBe(429);
      expect(over.body.error.code).toBe("RATE_LIMITED");
      expect(Number(over.headers["retry-after"])).toBeGreaterThan(0);
      expect(Number(await h.redis.ttl(`bf:rl-${r.name}:${s.tenantId}`))).toBeGreaterThan(3500);
      const other = await salonIn(h);
      expect((await call(h, r.method, r.url, { token: other.token, body: r.body })).status).not.toBe(429);
    });
});

/* ------------------------------------------------------------------ 4. the online booking's confirmation email */

describe("4. the online booking's confirmation email follows the messaging rules", () => {
  const slugOf = async (s: Salon) => (await q("SELECT slug FROM tenants WHERE id = $1", [s.tenantId]))[0].slug as string;
  let pn = 0;
  const localPhone = () => `97${String(Date.now() % 1_000_000).padStart(6, "0")}${String(++pn % 100).padStart(2, "0")}`;
  async function book(s: Salon, email: string, time = "10:00") {
    const r = await call(h, "POST", `/public/${await slugOf(s)}/bookings`, {
      origin: null,
      ip: freshIp(),
      body: { serviceIds: [s.svc.cut], staffId: s.staff[0], startsAt: at(nextWeekday(2), time), firstName: "Ann", phone: localPhone(), email },
    });
    expect(r.status).toBe(201);
  }
  const rules = (s: Salon, patch: Partial<MessagingRules>) => call(h, "PUT", "/messaging/rules", { token: s.token, body: { ...MESSAGING_RULES_DEFAULTS, ...patch } });
  const confirmations = async (to: string) => (await call(h, "GET", `/dev/mail?to=${encodeURIComponent(to)}&kind=booking_confirmation`)).body.data as unknown[];

  it("the defaults: sent", async () => {
    const s = await salonIn(h);
    const email = `ann-${randomUUID().slice(0, 8)}@example.test`;
    await book(s, email);
    expect((await waitForMail(h, email, "booking_confirmation")).subject).toMatch(/^Booking (confirmed|received)/);
  });

  it("automated messages switched off: not sent", async () => {
    const s = await salonIn(h);
    expect((await rules(s, { automatedOn: false })).status).toBe(200);
    const email = `ann-${randomUUID().slice(0, 8)}@example.test`;
    await book(s, email);
    await sleep(800);
    expect(await confirmations(email)).toEqual([]);
  });

  it("a day whose channels have no email: not sent", async () => {
    const s = await salonIn(h);
    expect((await rules(s, { daySchedule: { enabled: true, days: Array.from({ length: 7 }, () => ({ email: false, chat: ["sms" as const] })) } })).status).toBe(200);
    const email = `ann-${randomUUID().slice(0, 8)}@example.test`;
    await book(s, email);
    await sleep(800);
    expect(await confirmations(email)).toEqual([]);
    // The same salon with email on every day: sent.
    expect((await rules(s, { daySchedule: { enabled: true, days: Array.from({ length: 7 }, () => ({ email: true, chat: [] })) } })).status).toBe(200);
    const again = `ann-${randomUUID().slice(0, 8)}@example.test`;
    await book(s, again, "11:00");
    expect((await waitForMail(h, again, "booking_confirmation")).kind).toBe("booking_confirmation");
  });
});

/* ------------------------------------------------------------------ 5. WhatsApp-through-Twilio settings vs a disconnect */

describe("5. a WhatsApp-through-Twilio settings change at the moment of a disconnect", () => {
  async function twSalon() {
    const s = await salonIn(h);
    const r = await call(h, "PUT", "/whatsapp/twilio", { token: s.token, body: { accountSid: SID(), authToken: randomBytes(16).toString("hex"), from: "+14165550199" } });
    expect(r.status).toBe(200);
    return s;
  }
  const accounts = (s: Salon) => q("SELECT status, config_enc IS NULL AS no_keys, deleted_at IS NOT NULL AS gone FROM channel_accounts WHERE tenant_id = $1 AND channel = 'whatsapp' ORDER BY created_at", [s.tenantId]);

  it("a disconnect committed while the content change waits: refused (WA_NOT_CONNECTED), the let-go row keeps no keys", async () => {
    const s = await twSalon();
    // The disconnect, as DELETE /whatsapp/twilio does it, holds the row while the change comes in.
    await h.owner.query("BEGIN");
    await h.owner.query("UPDATE channel_accounts SET status = 'disconnected', config_enc = NULL, deleted_at = now() WHERE tenant_id = $1 AND channel = 'whatsapp' AND deleted_at IS NULL", [s.tenantId]);
    const change = call(h, "PUT", "/whatsapp/twilio/content", { token: s.token, body: { content: { booking_confirmed: { contentSid: `HX${randomBytes(16).toString("hex")}`, variables: ["first_name"] } } } });
    await sleep(400);
    await h.owner.query("COMMIT");
    const r = await change;
    expect([r.status, r.body.error?.code]).toEqual([400, "WA_NOT_CONNECTED"]);
    expect(await accounts(s)).toEqual([{ status: "disconnected", no_keys: true, gone: true }]);
  });

  it("the AI replies switch, likewise: refused, no keys written back", async () => {
    const s = await twSalon();
    await h.owner.query("BEGIN");
    await h.owner.query("UPDATE channel_accounts SET status = 'disconnected', config_enc = NULL, deleted_at = now() WHERE tenant_id = $1 AND channel = 'whatsapp' AND deleted_at IS NULL", [s.tenantId]);
    const change = call(h, "PUT", "/whatsapp/ai", { token: s.token, body: { enabled: true } });
    await sleep(400);
    await h.owner.query("COMMIT");
    const r = await change;
    expect([r.status, r.body.error?.code]).toEqual([409, "WHATSAPP_NOT_CONNECTED"]);
    expect(await accounts(s)).toEqual([{ status: "disconnected", no_keys: true, gone: true }]);
  });

  it("disconnected first, then the change: refused, nothing written", async () => {
    const s = await twSalon();
    expect((await call(h, "DELETE", "/whatsapp/twilio", { token: s.token })).status).toBe(200);
    const r = await call(h, "PUT", "/whatsapp/twilio/content", { token: s.token, body: { content: {} } });
    expect([r.status, r.body.error.code]).toEqual([400, "WA_NOT_CONNECTED"]);
    expect(await accounts(s)).toEqual([{ status: "disconnected", no_keys: true, gone: true }]);
  });

  it("connected: a change is kept (with the keys)", async () => {
    const s = await twSalon();
    const contentSid = `HX${randomBytes(16).toString("hex")}`;
    const r = await call(h, "PUT", "/whatsapp/twilio/content", { token: s.token, body: { content: { booking_confirmed: { contentSid, variables: ["first_name"] } } } });
    expect(r.status).toBe(200);
    expect(r.body.content).toEqual({ booking_confirmed: { contentSid, variables: ["first_name"] } });
    expect(await accounts(s)).toEqual([{ status: "connected", no_keys: false, gone: false }]);
  });
});
