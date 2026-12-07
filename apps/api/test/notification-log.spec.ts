// Phase 10 notification log (PLAN.md §2I "Notification log with status + retry", §5.9 notification_log; review log #41):
// every message is logged once per dedupe key, then sent by its channel — the salon's own Telegram, Viber or Twilio,
// or the platform's email and texts. A send that can get better (rate-limited, provider down) is tried again after
// 30 s, 2 min and 10 min, then fails; one that can't (blocked bot, bad keys, channel not connected) fails at once.
// A failed message can be sent again by hand from Automations → Message log (owners and managers, workflows.manage).
import { createHmac, randomInt, randomUUID } from "node:crypto";
import { withTenant } from "@salon/db";
import { type Notice, NotifyService, RETRY_AFTER_MS } from "../src/modules/messaging/notify.service";
import { call, type Harness, joinAs, openHarness, register as signUp, uniqueEmail, waitForMail } from "./support";

let h: Harness;
let notify: NotifyService;
beforeAll(async () => {
  h = await openHarness();
  notify = h.app.get(NotifyService);
});
afterAll(() => h.close());

type Calls = { data: { provider: string; method: string; account: string; body: Record<string, string> }[] };
const sent = async (provider: string, account: string) => ((await call(h, "GET", `/dev/channels?provider=${provider}&account=${encodeURIComponent(account)}`)).body as Calls).data;
const SID = () => `AC${createHmac("md5", String(Math.random())).digest("hex")}`;
const AUTH = "0123456789abcdef0123456789abcdef";

async function register() {
  const o = await signUp(h);
  const r = await h.owner.query("SELECT m.tenant_id FROM memberships m JOIN users u ON u.id = m.user_id WHERE u.email = $1", [o.email]);
  return { ...o, tenantId: r.rows[0].tenant_id as string };
}
/** Logged, not sent yet (the test sends it with `attempt`, so nothing races it). */
const add = (tenantId: string, n: Partial<Notice> & Pick<Notice, "channel" | "recipient">) =>
  withTenant(h.prisma, tenantId, (tx) => notify.add(tx, tenantId, { event: "test", dedupeKey: `test:${randomUUID()}`, body: "Hello from the salon", ...n }));
const row = async (id: string) =>
  (await h.owner.query("SELECT status, error, attempts, provider_id, sent_at, next_attempt_at FROM notification_log WHERE id = $1", [id])).rows[0] as {
    status: string;
    error: string | null;
    attempts: number;
    provider_id: string | null;
    sent_at: Date | null;
    next_attempt_at: Date | null;
  };
const logOf = async (token: string, query = "") => (await call(h, "GET", `/messaging/log${query}`, { token })).body as { data: { id: string; status: string; event: string; error: string | null; attempts: number }[]; counts: Record<string, number>; next: string | null };

describe("notification log", () => {
  it("logs a message once per dedupe key and sends it by email from the platform", async () => {
    const o = await register();
    const to = uniqueEmail("client");
    const key = `reminder_24h:${randomUUID()}:email`;
    const id = await add(o.tenantId, { channel: "email", recipient: to, dedupeKey: key, subject: "See you tomorrow", body: "Your cut is at 10:00.", link: "https://example.test/b/1" });
    expect(id).toEqual(expect.any(String));
    expect(await add(o.tenantId, { channel: "email", recipient: to, dedupeKey: key })).toBeNull();
    expect((await notify.attempt(o.tenantId, id!))?.status).toBe("sent");
    const mail = await waitForMail(h, to, "notify:test");
    expect(mail.subject).toBe("See you tomorrow");
    expect(mail.link).toBe("https://example.test/b/1");
    const r = await row(id!);
    expect(r).toMatchObject({ status: "sent", error: null, attempts: 1 });
    expect(r.sent_at).toBeInstanceOf(Date);
    // Sent once: a second go does nothing.
    expect(await notify.attempt(o.tenantId, id!)).toBeNull();
    expect((await row(id!)).attempts).toBe(1);
  });

  it("texts go from the salon's Twilio number, or the platform's sender when it has none", async () => {
    const o = await register();
    const platform = await add(o.tenantId, { channel: "sms", recipient: "+14165550111", body: "Your booking is confirmed", link: "https://example.test/b/2" });
    expect((await notify.attempt(o.tenantId, platform!))?.status).toBe("sent");
    const sms = (await call(h, "GET", "/dev/sms?to=%2B14165550111&kind=notify:test")).body.data as { text: string }[];
    expect(sms[0]!.text).toBe("Your booking is confirmed\nhttps://example.test/b/2");

    const sid = SID();
    await call(h, "PUT", "/channels/sms", { token: o.token, body: { channel: "sms", provider: "twilio", accountSid: sid, authToken: AUTH, from: "+16475550123" } });
    const own = await add(o.tenantId, { channel: "sms", recipient: "+14165550112" });
    expect((await notify.attempt(o.tenantId, own!))?.status).toBe("sent");
    expect((await sent("twilio", sid))[0]!.body).toMatchObject({ To: "+14165550112", From: "+16475550123", Body: "Hello from the salon" });
    expect((await row(own!)).provider_id).toMatch(/^SM/);
  });

  it("a send that can get better is tried again after 30 s, 2 min and 10 min, then fails; one that can't fails at once", async () => {
    const o = await register();
    const tg = `${randomInt(10_000_000, 99_999_999)}`;
    // Not connected: fails at once, with the reason.
    const early = await add(o.tenantId, { channel: "telegram", recipient: "12345" });
    expect(await notify.attempt(o.tenantId, early!)).toEqual({ status: "failed", error: "Telegram isn't connected (Settings → Channels)", providerId: null });

    await call(h, "PUT", "/channels/telegram", { token: o.token, body: { channel: "telegram", botToken: `${tg}:AAH4kq2Zx_9fJ-3vYpQrL8sTn0wEbCdUi` } });
    const busy = await add(o.tenantId, { channel: "telegram", recipient: "429" });
    for (const [i, wait] of RETRY_AFTER_MS.entries()) {
      const before = Date.now();
      expect((await notify.attempt(o.tenantId, busy!))?.status).toBe("queued");
      const r = await row(busy!);
      expect(r.attempts).toBe(i + 1);
      expect(r.error).toMatch(/Too Many Requests/);
      expect(r.next_attempt_at!.getTime() - before).toBeGreaterThanOrEqual(wait - 1000);
      expect(r.next_attempt_at!.getTime() - before).toBeLessThanOrEqual(wait + 5000);
    }
    expect((await notify.attempt(o.tenantId, busy!))?.status).toBe("failed");
    expect(await row(busy!)).toMatchObject({ status: "failed", attempts: 4, next_attempt_at: null });

    const blocked = await add(o.tenantId, { channel: "telegram", recipient: "403" });
    expect((await notify.attempt(o.tenantId, blocked!))?.status).toBe("failed");
    expect(await row(blocked!)).toMatchObject({ status: "failed", attempts: 1, error: expect.stringMatching(/blocked by the user/), next_attempt_at: null });

    const ok = await add(o.tenantId, { channel: "telegram", recipient: "777", body: "Fish & chips <b>" });
    expect((await notify.attempt(o.tenantId, ok!))?.status).toBe("sent");
    const calls = (await sent("telegram", tg)).filter((c) => c.method === "sendMessage" && c.body.chat_id === "777");
    expect(calls[0]!.body.text).toBe("Fish &amp; chips &lt;b&gt;");

    const wa = await add(o.tenantId, { channel: "whatsapp", recipient: "+14165550113" });
    // WhatsApp not connected: fails at once (Phase 11 sends through the salon's own number).
    expect(await notify.attempt(o.tenantId, wa!)).toMatchObject({ status: "failed", error: "WhatsApp isn't connected (Settings → Channels)" });
  });

  it("the log lists them newest first with counts and filters; a failed one is sent again by hand and audited", async () => {
    const o = await register();
    const sid = SID();
    await call(h, "PUT", "/channels/sms", { token: o.token, body: { channel: "sms", provider: "twilio", accountSid: sid, authToken: "0".repeat(32), from: "+16475550123" } });
    // The test text from Settings → Channels is logged too: refused keys, so failed.
    const t = await call(h, "POST", "/channels/sms/test", { token: o.token, body: { to: "+14165550100" } });
    expect(t.status).toBe(400);
    const mail = await add(o.tenantId, { channel: "email", recipient: uniqueEmail("c"), event: "booking_confirmed" });
    await notify.attempt(o.tenantId, mail!);

    const all = await logOf(o.token);
    expect(all.data.map((m) => m.event)).toEqual(["booking_confirmed", "channel_test"]);
    expect(all.counts).toEqual({ sent: 1, failed: 1 });
    expect(all.next).toBeNull();
    const failed = await logOf(o.token, "?status=failed");
    expect(failed.data).toHaveLength(1);
    expect(failed.data[0]).toMatchObject({ event: "channel_test", status: "failed", attempts: 1, error: "Authenticate (Twilio 20003)" });
    expect((await logOf(o.token, "?channel=email")).data).toHaveLength(1);
    expect((await logOf(o.token, "?q=%2B1416555")).data).toHaveLength(1);
    expect((await call(h, "GET", "/messaging/log?status=nope", { token: o.token })).status).toBe(400);

    // A sent one can't be sent again; the failed one, once the keys are right, can.
    expect((await call(h, "POST", `/messaging/log/${mail}/retry`, { token: o.token })).body.error.message).toBe("Only a failed message can be sent again");
    await call(h, "PUT", "/channels/sms", { token: o.token, body: { channel: "sms", provider: "twilio", accountSid: sid, authToken: AUTH, from: "+16475550123" } });
    const again = await call(h, "POST", `/messaging/log/${failed.data[0]!.id}/retry`, { token: o.token });
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({ status: "sent", attempts: 2, error: null });
    expect((await sent("twilio", sid))[0]!.body.Body).toMatch(/: this test shows texts to your clients will come from this number\.$/);
    const audit = await h.owner.query("SELECT action, diff FROM audit_logs WHERE tenant_id = $1 AND action = 'notification.retry'", [o.tenantId]);
    expect(audit.rows).toEqual([{ action: "notification.retry", diff: { event: "channel_test", channel: "sms" } }]);
    expect((await call(h, "POST", `/messaging/log/${randomUUID()}/retry`, { token: o.token })).status).toBe(404);
  });

  it("owners and managers see it, not the front desk; each salon only its own", async () => {
    const o = await register();
    const id = await add(o.tenantId, { channel: "whatsapp", recipient: "+14165550114" });
    await notify.attempt(o.tenantId, id!);
    const manager = await joinAs(h, o.token, "manager");
    const desk = await joinAs(h, o.token, "receptionist");
    expect((await logOf(manager.token)).data).toHaveLength(1);
    expect((await call(h, "GET", "/messaging/log", { token: desk.token })).status).toBe(403);
    expect((await call(h, "POST", `/messaging/log/${id}/retry`, { token: desk.token })).status).toBe(403);
    const other = await register();
    expect((await logOf(other.token)).data).toEqual([]);
    expect((await call(h, "POST", `/messaging/log/${id}/retry`, { token: other.token })).status).toBe(404);
    expect((await call(h, "GET", "/messaging/log")).status).toBe(401);
  });
});
