// Phase 10 channel accounts (PLAN.md §2I "Per-tenant credentials", review log #40): a salon connects its own Telegram
// bot, Viber bot and Twilio account in Settings → Channels. The token is checked with the provider and the webhook set
// (CHANNELS_MODE=fake answers as they do and keeps what was sent); keys are kept encrypted and never shown or audited.
// Webhook calls get in only with the salon's Telegram secret or Viber signature.
import { createHmac, randomBytes, randomInt } from "node:crypto";
import { call, type Harness, joinAs, openHarness, register as signUp } from "./support";

let h: Harness;
beforeAll(async () => {
  h = await openHarness();
});
afterAll(() => h.close());

type Calls = { data: { provider: string; method: string; account: string; body: Record<string, string> }[] };
const sent = async (provider: string, account: string) => ((await call(h, "GET", `/dev/channels?provider=${provider}&account=${encodeURIComponent(account)}`)).body as Calls).data;
const botId = () => String(randomInt(10_000_000, 99_999_999));
const tgToken = (id: string, secret = "AAH4kq2Zx_9fJ-3vYpQrL8sTn0wEbCdUi") => `${id}:${secret}`;
const viberToken = () => `4a5b${randomInt(1e9, 9e9)}-0d1c2b3a4f5e6d7c-8b9a0f1e2d3c4b5a`;
const SID = () => `AC${createHmac("md5", String(Math.random())).digest("hex")}`;
const AUTH = "0123456789abcdef0123456789abcdef";
/** A new salon with its id. */
async function register(hh: Harness) {
  const o = await signUp(hh);
  const r = await hh.owner.query("SELECT m.tenant_id FROM memberships m JOIN users u ON u.id = m.user_id WHERE u.email = $1", [o.email]);
  return { ...o, tenantId: r.rows[0].tenant_id as string };
}

describe("channel accounts", () => {
  it("connects a Telegram bot: token checked, webhook set with the salon's secret, nothing secret shown", async () => {
    const o = await register(h);
    const id = botId();
    const before = await call(h, "GET", "/channels", { token: o.token });
    expect(before.body).toEqual({
      fake: true,
      data: [
        { channel: "telegram", connected: false, hint: null, provider: null, connectedAt: null, inboundUrl: null },
        { channel: "viber", connected: false, hint: null, provider: null, connectedAt: null, inboundUrl: null },
        // Twilio's incoming texts: the URL the salon sets on its number (review log #49).
        { channel: "sms", connected: false, hint: null, provider: null, connectedAt: null, inboundUrl: `http://api.test/api/v1/hooks/sms/${o.tenantId}` },
      ],
    });
    const r = await call(h, "PUT", "/channels/telegram", { token: o.token, body: { channel: "telegram", botToken: tgToken(id) } });
    expect(r.status).toBe(200);
    expect(r.body.data[0]).toMatchObject({ channel: "telegram", connected: true, hint: `@salon_${id}_bot` });
    expect(JSON.stringify(r.body)).not.toContain("AAH4kq2");

    const hook = (await sent("telegram", id)).find((c) => c.method === "setWebhook")!;
    expect(hook.body.url).toMatch(new RegExp(`/api/v1/hooks/telegram/${o.tenantId}$`));
    expect(hook.body.secret_token).toMatch(/^[0-9a-f]{64}$/);

    // Telegram's calls get in with that secret only; another salon's secret doesn't work.
    const post = (tenant: string, secret?: string) =>
      call(h, "POST", `/hooks/telegram/${tenant}`, { origin: null, body: { update_id: 1 }, headers: secret ? { "x-telegram-bot-api-secret-token": secret } : {} });
    expect((await post(o.tenantId, hook.body.secret_token)).status).toBe(200);
    expect((await post(o.tenantId)).status).toBe(401);
    expect((await post(o.tenantId, "f".repeat(64))).status).toBe(401);
    const other = await register(h);
    expect((await post(other.tenantId, hook.body.secret_token)).status).toBe(401);
    expect((await post("not-a-salon", hook.body.secret_token)).status).toBe(401);

    // The keys are stored encrypted, and the audit log names the bot, not the token.
    const row = await h.owner.query("SELECT config_enc FROM channel_accounts WHERE tenant_id = $1 AND deleted_at IS NULL", [o.tenantId]);
    expect(row.rows[0].config_enc).not.toContain("AAH4kq2");
    const audit = await h.owner.query("SELECT action, diff FROM audit_logs WHERE tenant_id = $1 AND entity = 'channel_account'", [o.tenantId]);
    expect(audit.rows).toEqual([{ action: "channels.connect", diff: { channel: "telegram", account: `@salon_${id}_bot` } }]);
  });

  it("a token the provider refuses isn't kept; a wrong shape is caught before", async () => {
    const o = await register(h);
    const bad = await call(h, "PUT", "/channels/telegram", { token: o.token, body: { channel: "telegram", botToken: tgToken(botId(), "rejectedXXXXXXXXXXXXXXXXXXXXX") } });
    expect(bad.status).toBe(400);
    expect(bad.body.error.message).toBe("Telegram didn't accept this token. Check it and try again.");
    const shape = await call(h, "PUT", "/channels/telegram", { token: o.token, body: { channel: "telegram", botToken: "not a token" } });
    expect(shape.status).toBe(400);
    expect(shape.body.error.fields.botToken).toEqual(["Paste the token @BotFather gave you: digits, a colon, then letters and digits"]);
    const mismatch = await call(h, "PUT", "/channels/viber", { token: o.token, body: { channel: "telegram", botToken: tgToken(botId()) } });
    expect(mismatch.status).toBe(400);
    expect((await call(h, "PUT", "/channels/whatsapp", { token: o.token, body: { channel: "telegram", botToken: tgToken(botId()) } })).status).toBe(404);
    expect((await call(h, "GET", "/channels", { token: o.token })).body.data.every((c: { connected: boolean }) => !c.connected)).toBe(true);
  });

  it("connects a Viber bot; its calls get in with a signature made with the bot's token", async () => {
    const o = await register(h);
    const token = viberToken();
    const r = await call(h, "PUT", "/channels/viber", { token: o.token, body: { channel: "viber", authToken: token } });
    expect(r.body.data[1]).toMatchObject({ connected: true, hint: "Salon bot" });
    const hook = (await sent("viber", token.slice(-4))).find((c) => c.method === "set_webhook")!;
    expect(hook.body.url).toMatch(new RegExp(`/hooks/viber/${o.tenantId}$`));

    const body = JSON.stringify({ event: "message", sender: { id: "u1", name: "Asha" }, message: { type: "text", text: "hi" } });
    const post = (sig: string) =>
      h.app.inject({ method: "POST", url: `/api/v1/hooks/viber/${o.tenantId}`, headers: { "content-type": "application/json", "x-viber-content-signature": sig }, payload: body });
    expect((await post(createHmac("sha256", token).update(body).digest("hex"))).statusCode).toBe(200);
    expect((await post(createHmac("sha256", "someone-else").update(body).digest("hex"))).statusCode).toBe(401);

    // Disconnected: the keys are gone, so its calls aren't let in any more.
    expect((await call(h, "DELETE", "/channels/viber", { token: o.token })).body.data[1]).toMatchObject({ connected: false });
    expect((await post(createHmac("sha256", token).update(body).digest("hex"))).statusCode).toBe(401);
    expect((await call(h, "DELETE", "/channels/viber", { token: o.token })).status).toBe(404);
  });

  it("connects Twilio and sends a test text from the salon's number; replacing keeps one account", async () => {
    const o = await register(h);
    const sid = SID();
    expect((await call(h, "POST", "/channels/sms/test", { token: o.token, body: { to: "+14165550100" } })).body.error.message).toBe("Connect a text provider first");
    const r = await call(h, "PUT", "/channels/sms", { token: o.token, body: { channel: "sms", provider: "twilio", accountSid: sid, authToken: AUTH, from: "+16475550123" } });
    expect(r.body.data[2]).toMatchObject({ connected: true, hint: "+16475550123", provider: "twilio" });
    const t = await call(h, "POST", "/channels/sms/test", { token: o.token, body: { to: "+14165550100" } });
    expect(t.status).toBe(200);
    expect(t.body.providerId).toMatch(/^SM/);
    const texts = await sent("twilio", sid);
    expect(texts[0]!.body).toMatchObject({ To: "+14165550100", From: "+16475550123" });
    expect(texts[0]!.body.Body).toMatch(/: this test shows texts to your clients will come from this number\.$/);

    // New keys replace the old ones: still one account. Refused keys show on the number field.
    const sid2 = SID();
    await call(h, "PUT", "/channels/sms", { token: o.token, body: { channel: "sms", provider: "twilio", accountSid: sid2, authToken: "0".repeat(32), from: "+16475550124" } });
    const rows = await h.owner.query("SELECT count(*)::int AS n FROM channel_accounts WHERE tenant_id = $1 AND channel = 'sms' AND deleted_at IS NULL", [o.tenantId]);
    expect(rows.rows[0].n).toBe(1);
    const refused = await call(h, "POST", "/channels/sms/test", { token: o.token, body: { to: "+14165550100" } });
    expect(refused.status).toBe(400);
    expect(refused.body.error.fields.to).toEqual(["The text wasn't sent: Authenticate (Twilio 20003)"]);
    expect((await call(h, "POST", "/channels/sms/test", { token: o.token, body: { to: "416" } })).status).toBe(400);
  });

  it("connects MSG91 (India): texts go through its DLT template, one-way; switching from Twilio replaces it", async () => {
    const o = await register(h);
    const key = "412345AbCdEf0123456789";
    const tpl = `64f0c3a1${randomBytes(8).toString("hex")}`;
    // Its own fields only, each checked.
    const bad = await call(h, "PUT", "/channels/sms", { token: o.token, body: { channel: "sms", provider: "msg91", authKey: key, from: "+16475550123" } });
    expect(bad.status).toBe(400);
    expect(bad.body.error.fields).toEqual({ templateId: ["Required"], from: ["Not used with MSG91"] });

    await call(h, "PUT", "/channels/sms", { token: o.token, body: { channel: "sms", provider: "twilio", accountSid: SID(), authToken: AUTH, from: "+16475550123" } });
    const r = await call(h, "PUT", "/channels/sms", { token: o.token, body: { channel: "sms", provider: "msg91", authKey: key, templateId: tpl } });
    expect(r.status).toBe(200);
    // No incoming texts with MSG91: no URL to set, and the Twilio hook lets nothing in.
    expect(r.body.data[2]).toEqual(expect.objectContaining({ connected: true, hint: `MSG91 · ${tpl}`, provider: "msg91", inboundUrl: null }));
    expect(JSON.stringify(r.body)).not.toContain(key);
    const rows = await h.owner.query("SELECT count(*)::int AS n FROM channel_accounts WHERE tenant_id = $1 AND channel = 'sms' AND deleted_at IS NULL", [o.tenantId]);
    expect(rows.rows[0].n).toBe(1);
    const hook = await h.app.inject({ method: "POST", url: `/api/v1/hooks/sms/${o.tenantId}`, headers: { "content-type": "application/x-www-form-urlencoded", "x-twilio-signature": "x" }, payload: "From=%2B919812345678&Body=hi" });
    expect(hook.statusCode).toBe(401);

    // The test text: the flow API, the number without +, the message in the template's one variable.
    const t = await call(h, "POST", "/channels/sms/test", { token: o.token, body: { to: "+919812345678" } });
    expect(t.status).toBe(200);
    expect(t.body.providerId).toMatch(/^[0-9a-f]{24}$/);
    const texts = await sent("msg91", tpl);
    expect(texts[0]!.body).toMatchObject({ template_id: tpl, short_url: "0" });
    expect(texts[0]!.body.recipients).toEqual([{ mobiles: "919812345678", VAR1: expect.stringMatching(/: this test shows texts to your clients will come from this number\.$/) }]);

    // A key MSG91 refuses: said on the number field, as with Twilio.
    await call(h, "PUT", "/channels/sms", { token: o.token, body: { channel: "sms", provider: "msg91", authKey: "0".repeat(20), templateId: tpl } });
    const refused = await call(h, "POST", "/channels/sms/test", { token: o.token, body: { to: "+919812345678" } });
    expect(refused.status).toBe(400);
    expect(refused.body.error.fields.to).toEqual(["The text wasn't sent: Invalid authentication key (MSG91)"]);
  });

  it("owners and managers (settings.manage), not the front desk; each salon its own", async () => {
    const o = await register(h);
    const manager = await joinAs(h, o.token, "manager");
    const desk = await joinAs(h, o.token, "receptionist");
    expect((await call(h, "GET", "/channels", { token: desk.token })).status).toBe(403);
    expect((await call(h, "PUT", "/channels/telegram", { token: desk.token, body: { channel: "telegram", botToken: tgToken(botId()) } })).status).toBe(403);
    expect((await call(h, "GET", "/channels", { token: manager.token })).status).toBe(200);
    await call(h, "PUT", "/channels/telegram", { token: o.token, body: { channel: "telegram", botToken: tgToken(botId()) } });
    const other = await register(h);
    expect((await call(h, "GET", "/channels", { token: other.token })).body.data[0].connected).toBe(false);
    expect((await call(h, "GET", "/channels")).status).toBe(401);
  });
});
