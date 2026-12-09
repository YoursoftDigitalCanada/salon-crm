// Phase 18B: a salon connects its own email sender (Settings → Channels → Email sender): its SMTP server or its Resend
// account. Emails to its clients then come from its own address; account emails (sign-in, invitations, billing) and
// the team's own notices stay on the platform's sender. CHANNELS_MODE=fake plays the SMTP server and Resend (see
// channels/fake.ts and mail/sender.ts for the names and keys that fail), and the dev mailbox records which sender
// each mail went out through.
import { randomUUID } from "node:crypto";
import { Logger } from "@nestjs/common";
import { withTenant } from "@salon/db";
import { MailService, SENDER_COOLDOWN } from "../src/modules/mail/mail.service";
import { isPrivateAddress } from "../src/modules/mail/sender";
import { mails } from "../src/modules/mail/templates";
import { type Notice, NotifyService } from "../src/modules/messaging/notify.service";
import { salonIn, type Salon } from "./booking-fixtures";
import { call, freshIp, type Harness, joinAs, openHarness, waitForMail } from "./support";

let h: Harness;
let notify: NotifyService;
let mail: MailService;
/** Everything the API logged during the run: no password or key may ever be in it. */
const logged: string[] = [];
beforeAll(async () => {
  for (const level of ["log", "warn", "error", "debug", "verbose"] as const)
    jest.spyOn(Logger.prototype, level).mockImplementation(function (this: unknown, ...args: unknown[]) {
      logged.push(args.map(String).join(" "));
    });
  h = await openHarness();
  notify = h.app.get(NotifyService);
  mail = h.app.get(MailService);
});
afterAll(async () => {
  await h.close();
  jest.restoreAllMocks();
});

const PASSWORD = "Sm7p-Pa55word-Secret!";
const API_KEY = "re_Live_SecretKey_1234567890";
type Sender = { via: "platform" | "salon"; provider: string | null; from: string; replyTo: string | null; fallback?: string };
type Captured = { to: string; kind: string; subject: string; sender: Sender; attachments?: { filename: string; size: number }[] };

const unique = () => randomUUID().slice(0, 8);
async function salon(): Promise<Salon & { name: string; ownerEmail: string }> {
  const s = await salonIn(h);
  const r = await h.owner.query("SELECT t.name, u.email FROM tenants t JOIN memberships m ON m.tenant_id = t.id AND m.role = 'owner' JOIN users u ON u.id = m.user_id WHERE t.id = $1", [s.tenantId]);
  return { ...s, name: r.rows[0].name as string, ownerEmail: r.rows[0].email as string };
}
const smtp = (fromEmail: string, over: Record<string, unknown> = {}) => ({
  provider: "smtp",
  host: "smtp.mailhost.test",
  port: 587,
  security: "starttls",
  user: "salon-user",
  password: PASSWORD,
  fromName: "Studio Nova",
  fromEmail,
  replyTo: "desk@salon.test",
  ...over,
});
const resend = (fromEmail: string, over: Record<string, unknown> = {}) => ({ provider: "resend", apiKey: API_KEY, fromName: "Studio Nova", fromEmail, ...over });
const connect = (s: Salon, body: unknown, token = s.token) => call(h, "PUT", "/channels/email", { token, body });
const view = async (s: Salon) => (await call(h, "GET", "/channels/email", { token: s.token })).body;
const down = (fromEmail: string, mode: "auth" | "unreachable" | "ambiguous" | null) => call(h, "POST", "/dev/mail/sender-down", { origin: null, body: { fromEmail, mode } });
const mailsTo = async (to: string, kind?: string) => (await call(h, "GET", `/dev/mail?to=${encodeURIComponent(to)}${kind ? `&kind=${encodeURIComponent(kind)}` : ""}`)).body.data as Captured[];
const fakeCalls = async (provider: string, account: string) =>
  (await call(h, "GET", `/dev/channels?provider=${provider}&account=${encodeURIComponent(account)}`)).body.data as { body: Record<string, unknown> }[];
/** A client email in the notification log, sent now (no queue race). */
async function clientMail(s: Salon, over: Partial<Notice> = {}) {
  const c = await call(h, "POST", "/clients", { token: s.token, body: { firstName: "Mira", lastName: "Shah", email: `mira-${unique()}@example.org` } });
  expect(c.status).toBe(201);
  const to = c.body.email as string;
  const id = await withTenant(h.prisma, s.tenantId, (tx) =>
    notify.add(tx, s.tenantId, { event: "booking_confirmed", channel: "email", recipient: to, dedupeKey: `t:${randomUUID()}`, subject: "See you soon", body: "Your visit is booked.", clientId: c.body.id, ...over }),
  );
  const outcome = await notify.attempt(s.tenantId, id!);
  const row = (await h.owner.query("SELECT status, error, attempts, next_attempt_at FROM notification_log WHERE id = $1", [id])).rows[0];
  return { to, id: id!, outcome, row, got: await mailsTo(to, "notify:booking_confirmed") };
}

describe("connecting a salon's email sender", () => {
  it("not connected at first; only settings managers may see or change it; a test needs a sender", async () => {
    const s = await salon();
    expect(await view(s)).toEqual({ connected: false, provider: null, fromEmail: null, status: null, lastError: null, lastErrorAt: null, connectedAt: null });
    const stylist = await joinAs(h, s.token, "staff");
    expect((await call(h, "GET", "/channels/email", { token: stylist.token })).status).toBe(403);
    expect((await connect(s, smtp(`a-${unique()}@salon.test`), stylist.token)).status).toBe(403);
    expect((await call(h, "POST", "/channels/email/test", { token: stylist.token })).status).toBe(403);
    const t = await call(h, "POST", "/channels/email/test", { token: s.token });
    expect([t.status, t.body.error.code]).toEqual([409, "NOT_CONNECTED"]);
    expect((await call(h, "DELETE", "/channels/email", { token: s.token })).status).toBe(404);
  });

  it("refuses bad shapes: local or private servers, other ports, plain-text SMTP, line breaks in headers, bad addresses", async () => {
    const s = await salon();
    const from = `a-${unique()}@salon.test`;
    const field = async (body: unknown) => {
      // 13 saves on one salon: past the 10-an-hour limit on PUT /channels/email (rate-limit.guard.ts, phase18-review-fixes.spec.ts).
      await h.redis.del(`bf:rl-email-sender:${s.tenantId}`);
      const r = await connect(s, body);
      expect(r.status).toBe(400);
      return r.body.error.fields as Record<string, string[]>;
    };
    expect(Object.keys(await field(smtp(from, { host: "localhost" })))).toEqual(["host"]);
    expect(Object.keys(await field(smtp(from, { host: "10.0.0.5" })))).toEqual(["host"]);
    expect(Object.keys(await field(smtp(from, { host: "mail.corp.internal" })))).toEqual(["host"]);
    expect(Object.keys(await field(smtp(from, { port: 8080 })))).toEqual(["port"]);
    expect(Object.keys(await field(smtp(from, { port: 0 })))).toEqual(["port"]);
    expect(Object.keys(await field(smtp(from, { security: "none" })))).toEqual(["security"]);
    // Header injection: a line break in the From name, Reply-To or From address never reaches a header.
    expect(Object.keys(await field(smtp(from, { fromName: "Nova\r\nBcc: victim@example.org" })))).toEqual(["fromName"]);
    expect(Object.keys(await field(smtp(from, { fromName: 'Nova" <evil@example.org>' })))).toEqual(["fromName"]);
    expect(Object.keys(await field(smtp(from, { replyTo: "desk@salon.test\r\nBcc: victim@example.org" })))).toEqual(["replyTo"]);
    expect(Object.keys(await field(smtp(`x@salon.test\nBcc: victim@example.org`)))).toEqual(["fromEmail"]);
    expect(Object.keys(await field(smtp("not-an-address")))).toEqual(["fromEmail"]);
    expect(Object.keys(await field(smtp("me@localhost")))).toEqual(["fromEmail"]);
    expect(Object.keys(await field(resend(from, { apiKey: "sk_live_123" })))).toEqual(["apiKey"]);
    expect((await view(s)).connected).toBe(false);
  });

  it("SMTP: a server that doesn't exist, refuses the connection or the password isn't kept", async () => {
    const s = await salon();
    const from = `a-${unique()}@salon.test`;
    const bad = async (over: Record<string, unknown>) => {
      const r = await connect(s, smtp(from, over));
      expect(r.status).toBe(400);
      return [r.body.error.code, r.body.error.message];
    };
    expect(await bad({ host: "nowhere.invalid" })).toEqual(["SENDER_UNREACHABLE", "Couldn't find the server nowhere.invalid. Check its name."]);
    expect(await bad({ host: "refused.mailhost.test", port: 465, security: "tls" })).toEqual(["SENDER_UNREACHABLE", "refused.mailhost.test:465 refused the connection. Check the port."]);
    expect(await bad({ password: "rejected-password" })).toEqual(["SENDER_REJECTED", "The mail server refused the user name or password (535)."]);
    expect((await view(s)).connected).toBe(false);
    expect((await h.owner.query("SELECT count(*)::int AS n FROM channel_accounts WHERE tenant_id = $1 AND channel = 'email'", [s.tenantId])).rows[0].n).toBe(0);
  });

  it("Resend: an invalid key, or a From domain that isn't verified there, isn't kept; a sending-only key is", async () => {
    const s = await salon();
    const bad = async (body: unknown) => {
      const r = await connect(s, body);
      expect(r.status).toBe(400);
      return r.body.error.message as string;
    };
    expect(await bad(resend(`a@salon.test`, { apiKey: "re_rejected_0000000000" }))).toBe("Resend didn't accept this API key. Check it and try again.");
    expect(await bad(resend(`a@pending.test`))).toBe("Resend hasn't verified pending.test yet (not_started). Finish its DNS records in Resend → Domains.");
    expect(await bad(resend(`a@elsewhere.org`))).toBe("elsewhere.org isn't one of the domains in this Resend account. Add and verify it in Resend → Domains.");
    expect((await view(s)).connected).toBe(false);
    const ok = await connect(s, resend(`a-${unique()}@example.com`, { apiKey: "re_restricted_1234567890" }));
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ connected: true, provider: "resend", status: "connected" });
  });

  it("keeps the keys encrypted: never in the answer, the audit log or the logs", async () => {
    const s = await salon();
    const from = `hello-${unique()}@salon.test`;
    const r = await connect(s, smtp(from));
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ connected: true, provider: "smtp", fromEmail: from, status: "connected", lastError: null, lastErrorAt: null, connectedAt: expect.any(String) });
    const r2 = await connect(s, resend(`hi-${unique()}@salon.test`));
    expect(r2.body.provider).toBe("resend");
    for (const body of [JSON.stringify(r.body), JSON.stringify(r2.body), JSON.stringify(await view(s))]) {
      expect(body).not.toContain(PASSWORD);
      expect(body).not.toContain(API_KEY);
      expect(body).not.toContain("salon-user");
    }
    const rows = (await h.owner.query("SELECT config_enc, deleted_at FROM channel_accounts WHERE tenant_id = $1 AND channel = 'email' ORDER BY created_at", [s.tenantId])).rows;
    // The first one is replaced (soft-deleted, its keys dropped); the second's keys are encrypted.
    expect(rows.map((x) => [x.config_enc === null, x.deleted_at === null])).toEqual([[true, false], [false, true]]);
    expect(rows[1].config_enc).not.toContain(API_KEY);
    const audit = (await h.owner.query("SELECT action, diff FROM audit_logs WHERE tenant_id = $1 AND entity = 'channel_account' ORDER BY created_at", [s.tenantId])).rows;
    expect(audit).toEqual([
      { action: "channels.connect", diff: { channel: "email", provider: "smtp", account: from } },
      { action: "channels.connect", diff: { channel: "email", provider: "resend", account: expect.stringMatching(/@salon\.test$/) } },
    ]);
    // A failing sender's error, too, is in our words.
    await down(r2.body.fromEmail, "auth");
    await clientMail(s);
    expect(JSON.stringify(await view(s))).not.toContain(API_KEY);
    await down(r2.body.fromEmail, null);
    expect(logged.join("\n")).not.toContain(PASSWORD);
    expect(logged.join("\n")).not.toContain(API_KEY);
  });
});

describe("which sender a mail goes out through", () => {
  it("client emails come from the salon's own address; the team's new_booking notice and account emails stay on the platform's", async () => {
    const s = await salon();
    const from = `hello-${unique()}@salon.test`;
    expect((await connect(s, smtp(from))).status).toBe(200);
    const c = await clientMail(s);
    expect(c.outcome?.status).toBe("sent");
    expect(c.got).toHaveLength(1);
    expect(c.got[0]!.sender).toEqual({ via: "salon", provider: "smtp", from: `"Studio Nova" <${from}>`, replyTo: "desk@salon.test" });
    expect((await fakeCalls("smtp", from)).map((x) => x.body.to)).toEqual([c.to]);

    // The owner's notice about a new booking (a team notice about a client) stays on the platform's sender.
    const id = await withTenant(h.prisma, s.tenantId, (tx) =>
      notify.add(tx, s.tenantId, { event: "new_booking", channel: "email", recipient: s.ownerEmail, dedupeKey: `t:${randomUUID()}`, subject: "New booking", body: "Mira booked a cut.", clientId: null }),
    );
    await notify.attempt(s.tenantId, id!);
    const owner = await mailsTo(s.ownerEmail, "notify:new_booking");
    expect(owner[0]!.sender).toEqual({ via: "platform", provider: null, from: h.env.MAIL_FROM, replyTo: null });

    // A password reset is the platform's, with the platform's own From.
    expect((await call(h, "POST", "/auth/forgot", { body: { email: s.ownerEmail }, ip: freshIp() })).status).toBe(204);
    await waitForMail(h, s.ownerEmail, "reset_password");
    expect((await mailsTo(s.ownerEmail, "reset_password"))[0]!.sender).toEqual({ via: "platform", provider: null, from: h.env.MAIL_FROM, replyTo: null });
    // An invitation too.
    const invite = `new-${unique()}@example.org`;
    expect((await call(h, "POST", "/invitations", { token: s.token, body: { email: invite, role: "receptionist" } })).status).toBeLessThan(300);
    await waitForMail(h, invite, "invitation");
    expect((await mailsTo(invite, "invitation"))[0]!.sender.via).toBe("platform");
    // Nothing of those went through the salon's server.
    expect(await fakeCalls("smtp", from)).toHaveLength(1);
  });

  it("without a sender of its own, a client email goes through the platform with the salon's name", async () => {
    const s = await salon();
    const c = await clientMail(s);
    const address = /<([^>]+)>/.exec(h.env.MAIL_FROM)?.[1] ?? h.env.MAIL_FROM;
    expect(c.got[0]!.sender).toEqual({ via: "platform", provider: null, from: `"${s.name}" <${address}>`, replyTo: null });
  });

  it("the receipt's PDF is attached through SMTP and through Resend", async () => {
    const s = await salon();
    const sale = await call(h, "POST", "/sales", { token: s.token, body: { items: [{ type: "service", refId: s.svc.cut, staffId: s.staff[0] }], payments: [{ method: "cash", amount: "500" }] } });
    expect(sale.status).toBe(201);
    const smtpFrom = `bills-${unique()}@salon.test`;
    await connect(s, smtp(smtpFrom));
    const to1 = `r1-${unique()}@example.org`;
    expect((await call(h, "POST", `/sales/${sale.body.id}/send`, { token: s.token, body: { channel: "email", to: to1 } })).status).toBe(200);
    const m1 = (await mailsTo(to1, "receipt"))[0]!;
    expect(m1.sender.via).toBe("salon");
    expect(m1.attachments).toEqual([{ filename: expect.stringMatching(/\.pdf$/), size: expect.any(Number) }]);
    expect(m1.attachments![0]!.size).toBeGreaterThan(1000);
    const viaSmtp = (await fakeCalls("smtp", smtpFrom))[0]!.body.attachments as { size: number }[];
    expect(viaSmtp[0]!.size).toBe(m1.attachments![0]!.size);

    const resendFrom = `bills-${unique()}@example.com`;
    await connect(s, resend(resendFrom));
    const to2 = `r2-${unique()}@example.org`;
    expect((await call(h, "POST", `/sales/${sale.body.id}/send`, { token: s.token, body: { channel: "email", to: to2 } })).status).toBe(200);
    expect((await mailsTo(to2, "receipt"))[0]!.sender).toMatchObject({ via: "salon", provider: "resend" });
    const viaResend = (await fakeCalls("resend", resendFrom))[0]!.body;
    expect(viaResend).toMatchObject({ from: `"Studio Nova" <${resendFrom}>`, to: [to2], reply_to: null });
    expect((viaResend.attachments as { size: number }[])[0]!.size).toBe(m1.attachments![0]!.size);
  });

  it("a subject with a line break (a template saved before) is sent on one line; new templates can't have one", async () => {
    const s = await salon();
    const from = `hello-${unique()}@salon.test`;
    await connect(s, smtp(from));
    const to = `inj-${unique()}@example.org`;
    await mail.sendAsSalon(s.tenantId, mails.message("notify:test", to, s.name, "Hello\r\nBcc: victim@example.org", "Hi", null, null));
    const got = (await mailsTo(to))[0]!;
    expect(got.subject).toBe("Hello Bcc: victim@example.org");
    expect((await fakeCalls("smtp", from))[0]!.body.subject).toBe("Hello Bcc: victim@example.org");
    const t = await call(h, "PUT", "/messaging/templates/reminder_24h", { token: s.token, body: { channel: "email", locale: "en", subject: "Hi\nBcc: victim@example.org", body: "See you" } });
    expect([t.status, Object.keys(t.body.error.fields)]).toEqual([400, ["subject"]]);
  });
});

describe("when the salon's sender fails", () => {
  it("falls back to the platform for that email (Reply-To the salon), marks the sender failing, rests it, and comes back after a good test", async () => {
    const s = await salon();
    const from = `hello-${unique()}@salon.test`;
    await connect(s, smtp(from, { replyTo: undefined }));
    await down(from, "auth");
    const c = await clientMail(s);
    expect(c.outcome?.status).toBe("sent");
    expect(c.got).toHaveLength(1);
    const address = /<([^>]+)>/.exec(h.env.MAIL_FROM)?.[1] ?? h.env.MAIL_FROM;
    expect(c.got[0]!.sender).toEqual({ via: "platform", provider: null, from: `"${s.name}" <${address}>`, replyTo: from, fallback: "The mail server refused the user name or password (535)." });
    expect(await view(s)).toMatchObject({ connected: true, status: "error", lastError: "The mail server refused the user name or password (535).", lastErrorAt: expect.any(String) });
    expect(logged.some((l) => l.includes(`salon sender failed for ${s.tenantId} (smtp, auth`))).toBe(true);

    // Resting: the next one goes straight to the platform, without trying the salon's server.
    await down(from, null);
    const next = await clientMail(s);
    expect(next.got[0]!.sender).toMatchObject({ via: "platform", fallback: "resting after a failure" });
    expect(await fakeCalls("smtp", from)).toHaveLength(0);

    // The test email goes to the signed-in user, through the salon's sender only, and puts it back.
    const t = await call(h, "POST", "/channels/email/test", { token: s.token });
    expect(t.status).toBe(200);
    expect(t.body).toEqual({ sent: true, to: s.ownerEmail });
    expect((await mailsTo(s.ownerEmail, "sender_test"))[0]!.sender).toMatchObject({ via: "salon", provider: "smtp" });
    expect(await view(s)).toMatchObject({ status: "connected", lastError: null });
    expect((await clientMail(s)).got[0]!.sender.via).toBe("salon");
  });

  it("a failing test email says why and marks the sender, without falling back", async () => {
    const s = await salon();
    const from = `hello-${unique()}@example.com`;
    await connect(s, resend(from));
    await down(from, "auth");
    const t = await call(h, "POST", "/channels/email/test", { token: s.token });
    expect([t.status, t.body.error.message]).toEqual([400, "Resend didn't accept this API key. Check it and try again."]);
    expect(await mailsTo(s.ownerEmail, "sender_test")).toHaveLength(0);
    expect((await view(s)).status).toBe("error");
    await down(from, null);
  });

  it("a send that may have arrived (connection dropped after the message) is not sent again, by any sender", async () => {
    const s = await salon();
    const from = `hello-${unique()}@salon.test`;
    await connect(s, smtp(from));
    await down(from, "ambiguous");
    const c = await clientMail(s);
    expect(c.outcome?.status).toBe("failed");
    expect(c.row).toMatchObject({ status: "failed", attempts: 1, next_attempt_at: null });
    expect(c.row.error).toMatch(/may or may not have arrived/);
    expect(c.got).toHaveLength(0);
    // A receipt at the till (after the 10-minute rest): not "try again", since it may have arrived.
    await h.redis.del(`${SENDER_COOLDOWN}${s.tenantId}`);
    const sale = await call(h, "POST", "/sales", { token: s.token, body: { items: [{ type: "service", refId: s.svc.cut, staffId: s.staff[0] }], payments: [{ method: "cash", amount: "500" }] } });
    const to = `r-${unique()}@example.org`;
    const r = await call(h, "POST", `/sales/${sale.body.id}/send`, { token: s.token, body: { channel: "email", to } });
    expect([r.status, r.body.error.code]).toEqual([502, "SEND_UNCERTAIN"]);
    expect(await mailsTo(to)).toHaveLength(0);
    await down(from, null);
  });

  it("Resend: the platform's fallback when Resend is down; the idempotency key is the message's", async () => {
    const s = await salon();
    const from = `hello-${unique()}@example.com`;
    await connect(s, resend(from));
    const ok = await clientMail(s);
    expect((await fakeCalls("resend", from))[0]!.body.idempotencyKey).toBe(`notify-${ok.id}`);
    await down(from, "unreachable");
    const c = await clientMail(s);
    expect(c.got[0]!.sender).toMatchObject({ via: "platform", fallback: "Resend didn't answer. Try again in a minute." });
    await down(from, null);
  });
});

describe("isolation and disconnecting", () => {
  it("salon B never sees or uses salon A's sender", async () => {
    const a = await salon();
    const b = await salon();
    const from = `a-${unique()}@salon.test`;
    await connect(a, smtp(from));
    expect((await view(b)).connected).toBe(false);
    const c = await clientMail(b);
    expect(c.got[0]!.sender.via).toBe("platform");
    expect(c.got[0]!.sender.from).toContain(b.name);
    // B disconnecting (it has nothing) doesn't touch A's; B's test email has no sender.
    expect((await call(h, "DELETE", "/channels/email", { token: b.token })).status).toBe(404);
    expect((await call(h, "POST", "/channels/email/test", { token: b.token })).status).toBe(409);
    expect((await view(a)).connected).toBe(true);
    // Under B's tenant, A's row isn't visible (row-level security).
    const seen = await withTenant(h.prisma, b.tenantId, (tx) => tx.channelAccount.count({ where: { channel: "email" } }));
    expect(seen).toBe(0);
    expect(await fakeCalls("smtp", from)).toHaveLength(0);
  });

  it("disconnecting drops the keys; client emails go back to the platform's sender", async () => {
    const s = await salon();
    const from = `a-${unique()}@salon.test`;
    await connect(s, smtp(from));
    const r = await call(h, "DELETE", "/channels/email", { token: s.token });
    expect([r.status, r.body.connected]).toEqual([200, false]);
    const row = (await h.owner.query("SELECT config_enc, status, deleted_at FROM channel_accounts WHERE tenant_id = $1 AND channel = 'email'", [s.tenantId])).rows[0];
    expect(row).toMatchObject({ config_enc: null, status: "disconnected" });
    expect(row.deleted_at).not.toBeNull();
    expect((await clientMail(s)).got[0]!.sender.via).toBe("platform");
    const audit = (await h.owner.query("SELECT action FROM audit_logs WHERE tenant_id = $1 AND entity = 'channel_account' ORDER BY created_at", [s.tenantId])).rows.map((x) => x.action);
    expect(audit).toEqual(["channels.connect", "channels.disconnect"]);
  });
});

describe("SMTP servers on private networks", () => {
  it("are refused by address", () => {
    for (const ip of ["127.0.0.1", "10.1.2.3", "172.16.0.1", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "::1", "fd00::1", "fe80::1", "::ffff:10.0.0.1"]) expect([ip, isPrivateAddress(ip)]).toEqual([ip, true]);
    for (const ip of ["8.8.8.8", "142.250.72.14", "2607:f8b0:4005:80b::200e"]) expect([ip, isPrivateAddress(ip)]).toEqual([ip, false]);
  });
});
