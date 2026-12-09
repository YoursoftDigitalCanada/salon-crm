// Phase 18C: a salon connects WhatsApp with its own Meta app and System User token instead of Embedded Signup. With
// CHANNELS_MODE=fake the stand-in plays Meta: POST /dev/whatsapp/own-app makes an app, a token issued to it and an
// account with one number (test values made up by the stand-in), and the Graph API answers for them as Meta would
// (debug_token, the number, the account's numbers, subscribed_apps, register). The salon's own webhook is
// /hooks/whatsapp/salon/:tenantId, let in only with that salon's verify token and app secret.
import { createHmac, randomUUID } from "node:crypto";
import { Logger } from "@nestjs/common";
import { ChannelsService } from "../src/modules/channels/channels.service";
import { fakeChannels } from "../src/modules/channels/fake";
import { WhatsAppService } from "../src/modules/whatsapp/whatsapp.service";
import { type Salon, salonIn } from "./booking-fixtures";
import { call, type Harness, openHarness } from "./support";

let h: Harness;
beforeAll(async () => {
  h = await openHarness();
});
afterAll(() => h.close());

const PLATFORM_SECRET = "fake-meta-app-secret-for-tests";
type OwnApp = { appId: string; appSecret: string; accessToken: string; wabaId: string; phoneNumberId: string; displayNumber: string };
type Sent = { method: string; account: string; body: Record<string, unknown> };
const devApp = async (hh: Harness, body: Record<string, unknown> = {}) => (await call(hh, "POST", "/dev/whatsapp/own-app", { origin: null, body })).body as OwnApp;
const form = (a: OwnApp, over: Record<string, unknown> = {}) => ({ appId: a.appId, appSecret: a.appSecret, accessToken: a.accessToken, wabaId: a.wabaId, phoneNumberId: a.phoneNumberId, ...over });
const connect = (hh: Harness, s: { token: string }, body: Record<string, unknown>) => call(hh, "POST", "/whatsapp/own-app", { token: s.token, body });
const sent = async (account: string) => ((await call(h, "GET", `/dev/channels?provider=whatsapp&account=${account}`)).body as { data: Sent[] }).data;
const sign = (secret: string, payload: string) => `sha256=${createHmac("sha256", secret).update(payload).digest("hex")}`;
const salonHook = (tenantId: string, payload: string, secret: string, sig?: string) =>
  h.app.inject({ method: "POST", url: `/api/v1/hooks/whatsapp/salon/${tenantId}`, headers: { "content-type": "application/json", ...(secret || sig ? { "x-hub-signature-256": sig ?? sign(secret, payload) } : {}) }, payload });
const platformHook = (payload: string) =>
  h.app.inject({ method: "POST", url: "/api/v1/hooks/whatsapp", headers: { "content-type": "application/json", "x-hub-signature-256": sign(PLATFORM_SECRET, payload) }, payload });
const challenge = (tenantId: string, verifyToken: string) =>
  h.app.inject({ method: "GET", url: `/api/v1/hooks/whatsapp/salon/${tenantId}?hub.mode=subscribe&hub.challenge=8812&hub.verify_token=${encodeURIComponent(verifyToken)}` });
const textFrom = (phoneNumberId: string, wabaId = "1") =>
  JSON.stringify({
    object: "whatsapp_business_account",
    entry: [{ id: wabaId, changes: [{ field: "messages", value: { messaging_product: "whatsapp", metadata: { display_phone_number: "15550783881", phone_number_id: phoneNumberId }, contacts: [{ profile: { name: "Asha" }, wa_id: "16505551234" }], messages: [{ from: "16505551234", id: `wamid.${randomUUID()}`, timestamp: "1749416383", type: "text", text: { body: "Hi" } }] } }] }],
  });
const templateEvent = (wabaId: string) =>
  JSON.stringify({ object: "whatsapp_business_account", entry: [{ id: wabaId, changes: [{ field: "message_template_status_update", value: { event: "APPROVED", message_template_id: 123456789012345, message_template_name: "x_v1", message_template_language: "en", reason: "NONE" } }] }] });
const qualityEvent = (wabaId: string) =>
  JSON.stringify({ object: "whatsapp_business_account", entry: [{ id: wabaId, changes: [{ field: "phone_number_quality_update", value: { display_phone_number: "15550000000", event: "THROUGHPUT_UPGRADE", current_limit: "TIER_10K" } }] }] });
const rows = async (sql: string, params: unknown[] = []) => (await h.owner.query(sql, params)).rows;
async function ownSalon(): Promise<Salon & { app: OwnApp; verifyToken: string }> {
  const s = await salonIn(h);
  const app = await devApp(h);
  const r = await connect(h, s, form(app));
  expect(r.status).toBe(200);
  return { ...s, app, verifyToken: r.body.account.ownApp.verifyToken as string };
}
async function embeddedSalon() {
  const s = await salonIn(h);
  const su = (await call(h, "POST", "/dev/whatsapp/signup", { origin: null, body: {} })).body as { code: string; wabaId: string; phoneNumberId: string };
  expect((await call(h, "POST", "/whatsapp/embedded-signup", { token: s.token, body: su })).status).toBe(200);
  return { ...s, wabaId: su.wabaId, phoneNumberId: su.phoneNumberId };
}

describe("WhatsApp with the salon's own Meta app: connecting", () => {
  it("checks the token with Meta, subscribes the salon's app, keeps the secrets encrypted and shows the webhook settings", async () => {
    const s = await salonIn(h);
    const app = await devApp(h, { displayNumber: "+1 416-555-0177" });
    const warn = jest.spyOn(Logger.prototype, "warn");
    const r = await connect(h, s, form(app));
    expect(r.status).toBe(200);
    expect(r.body.account).toMatchObject({
      wabaId: app.wabaId,
      phoneNumberId: app.phoneNumberId,
      displayNumber: "+1 416-555-0177",
      connectedVia: "own_app",
      coexistence: false,
      appSync: null,
      ownApp: {
        appId: app.appId,
        callbackUrl: `http://api.test/api/v1/hooks/whatsapp/salon/${s.tenantId}`,
        verifyToken: expect.stringMatching(/^[A-Za-z0-9_-]{32}$/),
        fields: ["messages", "message_template_status_update", "phone_number_quality_update", "account_update", "user_preferences"],
      },
    });
    // Never the token or the app secret back, in this answer or the account view.
    const view = await call(h, "GET", "/whatsapp/account", { token: s.token });
    for (const body of [r.body, view.body]) {
      expect(JSON.stringify(body)).not.toContain(app.accessToken);
      expect(JSON.stringify(body)).not.toContain(app.appSecret);
    }
    expect(view.body.account.ownApp.verifyToken).toBe(r.body.account.ownApp.verifyToken);

    // Meta: debug_token with the salon's app, the account subscribed for that app, no registration without a PIN.
    expect((await sent(app.appId)).map((c) => c.method)).toContain("debug_token");
    const subscribed = (await sent(app.wabaId)).filter((c) => c.method === "subscribed_apps");
    expect(subscribed.map((c) => c.body)).toEqual([{ app: app.appId }]);
    expect((await sent(app.phoneNumberId)).map((c) => c.method)).not.toContain("register");

    const row = (await rows("SELECT connected_via, app_id, access_token_enc, own_app_enc, status FROM wa_accounts WHERE tenant_id = $1 AND deleted_at IS NULL", [s.tenantId]))[0];
    expect(row).toMatchObject({ connected_via: "own_app", app_id: app.appId, status: "connected" });
    for (const v of [row.access_token_enc, row.own_app_enc]) {
      expect(v).toMatch(/^[A-Za-z0-9+/]+=*$/);
      expect(v).not.toContain(app.accessToken);
      expect(v).not.toContain(app.appSecret);
      expect(v).not.toContain(r.body.account.ownApp.verifyToken);
    }
    const audit = await rows("SELECT action, diff FROM audit_logs WHERE tenant_id = $1 AND entity = 'wa_account'", [s.tenantId]);
    expect(audit).toEqual([{ action: "whatsapp.connect", diff: { wabaId: app.wabaId, phoneNumberId: app.phoneNumberId, number: "+1 416-555-0177", via: "own_app", appId: app.appId } }]);
    const logged = JSON.stringify(warn.mock.calls);
    expect(logged).not.toContain(app.accessToken);
    expect(logged).not.toContain(app.appSecret);
    warn.mockRestore();

    // Quality and limit are read with the salon's token; the app's chats copy is an Embedded Signup feature.
    expect((await call(h, "POST", "/whatsapp/account/check", { token: s.token })).body.account).toMatchObject({ qualityRating: "GREEN", messagingLimit: "TIER_250" });
    const sync = await call(h, "POST", "/whatsapp/account/app-sync", { token: s.token });
    expect(sync.body.error).toMatchObject({ code: "WA_NOT_COEXISTENCE" });
  });

  it("registers the number only with the owner's PIN", async () => {
    const s = await salonIn(h);
    const app = await devApp(h);
    expect((await connect(h, s, form(app, { pin: "482915" }))).status).toBe(200);
    const reg = (await sent(app.phoneNumberId)).filter((c) => c.method === "register");
    expect(reg.map((c) => c.body)).toEqual([{ messaging_product: "whatsapp", pinLength: 6 }]);
    const bad = await connect(h, s, form(app, { pin: "12" }));
    expect(bad.status).toBe(400);
    expect(bad.body.error.code).toBe("VALIDATION_ERROR");
  });

  it("refuses an invalid token, a wrong secret, another app's token, missing permissions and wrong ids, with clear reasons", async () => {
    const s = await salonIn(h);
    const app = await devApp(h);
    const other = await devApp(h);
    const warn = jest.spyOn(Logger.prototype, "warn");
    const cases: Array<[Record<string, unknown>, string, string]> = [
      [form(app, { accessToken: `EAAfakeNeverIssued${"0".repeat(20)}` }), "WA_TOKEN_INVALID", "accessToken"],
      [form(app, { appSecret: "0".repeat(32) }), "WA_APP_SECRET_INVALID", "appSecret"],
      [form(app, { accessToken: other.accessToken }), "WA_TOKEN_WRONG_APP", "accessToken"],
      // A number of another account: the token can't read it.
      [form(app, { phoneNumberId: other.phoneNumberId }), "WA_NUMBER_NOT_FOUND", "phoneNumberId"],
      // An account the token doesn't have.
      [form(app, { wabaId: other.wabaId }), "WA_WABA_NOT_FOUND", "wabaId"],
    ];
    for (const [body, code, field] of cases) {
      const r = await connect(h, s, body);
      expect([code, r.status]).toEqual([code, 400]);
      expect(r.body.error.code).toBe(code);
      expect(Object.keys(r.body.error.fields ?? {})).toEqual([field]);
      expect(JSON.stringify(r.body)).not.toContain(app.appSecret);
    }
    // Missing permission: a token with messaging only.
    const narrow = await devApp(h, { scopes: ["whatsapp_business_messaging"] });
    const scopes = await connect(h, s, form(narrow));
    expect(scopes.body.error).toMatchObject({ code: "WA_SCOPES_MISSING" });
    expect(scopes.body.error.message).toContain("whatsapp_business_management");
    // A number the token reads but that isn't in that account any more.
    const moved = await devApp(h);
    const rec = JSON.parse((await h.redis.get(`dev:wa:signup:token:${moved.accessToken}`))!) as Record<string, unknown>;
    await h.redis.set(`dev:wa:signup:token:${moved.accessToken}`, JSON.stringify({ ...rec, notInAccount: true }), "EX", 3600);
    expect((await connect(h, s, form(moved))).body.error).toMatchObject({ code: "WA_NUMBER_NOT_IN_WABA" });
    // Nothing kept, no subscription made for any refused try; no secret in the logs.
    expect(await rows("SELECT id FROM wa_accounts WHERE tenant_id = $1", [s.tenantId])).toEqual([]);
    expect((await sent(app.wabaId)).filter((c) => c.method === "subscribed_apps")).toEqual([]);
    const logged = JSON.stringify(warn.mock.calls);
    for (const secret of [app.appSecret, app.accessToken, other.accessToken, narrow.accessToken, moved.accessToken]) expect(logged).not.toContain(secret);
    warn.mockRestore();
    // Bad shapes never reach Meta. (This salon has used up its 10 connects an hour above: the limit is reset here; it is
    // tested in phase18-review-fixes.spec.ts.)
    await h.redis.del(`bf:rl-wa-own-app:${s.tenantId}`);
    for (const over of [{ appId: "abc" }, { appSecret: "short" }, { accessToken: "has spaces in it that are not allowed" }, { wabaId: "12" }, { phoneNumberId: "+14165550100" }]) {
      const r = await connect(h, s, form(app, over));
      expect(r.status).toBe(400);
      expect(r.body.error.code).toBe("VALIDATION_ERROR");
    }
    expect((await call(h, "POST", "/whatsapp/own-app", { body: form(app) })).status).toBe(401);
  });

  it("a number another salon has is refused before any call to Meta, without saying which salon", async () => {
    const a = await ownSalon();
    const b = await salonIn(h);
    // B somehow holds a token for A's number (same app): refused up front.
    const tok = `EAAfakeOwnSame${randomUUID().replace(/-/g, "")}`;
    await h.redis.set(`dev:wa:signup:token:${tok}`, (await h.redis.get(`dev:wa:signup:token:${a.app.accessToken}`))!, "EX", 3600);
    const before = (await sent(a.app.appId)).length;
    const r = await connect(h, b, form(a.app, { accessToken: tok }));
    expect(r.status).toBe(409);
    expect(r.body.error).toMatchObject({ code: "WA_NUMBER_TAKEN" });
    expect(JSON.stringify(r.body)).not.toContain(a.tenantId);
    expect((await sent(a.app.appId)).length).toBe(before);
    // A number connected through Embedded Signup elsewhere, likewise.
    const e = await embeddedSalon();
    const app = await devApp(h);
    const rec = JSON.parse((await h.redis.get(`dev:wa:signup:token:${app.accessToken}`))!) as Record<string, unknown>;
    await h.redis.set(`dev:wa:signup:token:${app.accessToken}`, JSON.stringify({ ...rec, wabaId: e.wabaId, phoneNumberId: e.phoneNumberId }), "EX", 3600);
    expect((await connect(h, b, form(app, { wabaId: e.wabaId, phoneNumberId: e.phoneNumberId }))).body.error).toMatchObject({ code: "WA_NUMBER_TAKEN" });
  });

  it("reconnecting with the other method replaces the old connection cleanly", async () => {
    const s = await ownSalon();
    // Own app → Embedded Signup with another number: the own app's secrets go, and so does its webhook.
    const su = (await call(h, "POST", "/dev/whatsapp/signup", { origin: null, body: {} })).body as { code: string; wabaId: string; phoneNumberId: string };
    const es = await call(h, "POST", "/whatsapp/embedded-signup", { token: s.token, body: su });
    expect(es.body.account).toMatchObject({ connectedVia: "embedded_signup", ownApp: null, phoneNumberId: su.phoneNumberId });
    expect(await rows("SELECT phone_number_id, connected_via, app_id, own_app_enc IS NULL AS no_secret, access_token_enc IS NULL AS no_token, deleted_at IS NULL AS live FROM wa_accounts WHERE tenant_id = $1 ORDER BY created_at", [s.tenantId])).toEqual([
      { phone_number_id: s.app.phoneNumberId, connected_via: "own_app", app_id: s.app.appId, no_secret: true, no_token: true, live: false },
      { phone_number_id: su.phoneNumberId, connected_via: "embedded_signup", app_id: null, no_secret: true, no_token: false, live: true },
    ]);
    expect((await challenge(s.tenantId, s.verifyToken)).statusCode).toBe(401);
    // Embedded Signup → own app again (same number as before comes back, a new verify token since it was let go).
    const back = await connect(h, s, form(s.app));
    expect(back.body.account).toMatchObject({ connectedVia: "own_app", phoneNumberId: s.app.phoneNumberId });
    expect(back.body.account.ownApp.verifyToken).not.toBe(s.verifyToken);
    expect(await rows("SELECT phone_number_id, connected_via FROM wa_accounts WHERE tenant_id = $1 AND deleted_at IS NULL", [s.tenantId])).toEqual([{ phone_number_id: s.app.phoneNumberId, connected_via: "own_app" }]);
    // Reconnecting the own app (a new token, say) keeps the verify token already pasted in Meta.
    const again = await connect(h, s, form(s.app));
    expect(again.body.account.ownApp.verifyToken).toBe(back.body.account.ownApp.verifyToken);
  });
});

describe("the salon's own webhook", () => {
  it("answers Meta's handshake only with that salon's verify token", async () => {
    const a = await ownSalon();
    const b = await ownSalon();
    const ok = await challenge(a.tenantId, a.verifyToken);
    expect(ok.statusCode).toBe(200);
    expect(ok.body).toBe("8812");
    expect(ok.headers["content-type"]).toContain("text/plain");
    expect((await challenge(a.tenantId, b.verifyToken)).statusCode).toBe(401);
    expect((await challenge(b.tenantId, a.verifyToken)).statusCode).toBe(401);
    expect((await challenge(a.tenantId, "wrong")).statusCode).toBe(401);
    expect((await challenge(randomUUID(), a.verifyToken)).statusCode).toBe(401);
    expect((await challenge("not-a-salon", a.verifyToken)).statusCode).toBe(401);
    // The platform's handshake doesn't take a salon's token, nor the reverse.
    expect((await h.app.inject({ method: "GET", url: `/api/v1/hooks/whatsapp?hub.mode=subscribe&hub.challenge=1&hub.verify_token=${a.verifyToken}` })).statusCode).toBe(401);
    expect((await challenge(a.tenantId, "fake-whatsapp-verify-token")).statusCode).toBe(401);
  });

  it("takes posts signed with that salon's app secret, for its own number and account only", async () => {
    const a = await ownSalon();
    const b = await ownSalon();
    const e = await embeddedSalon();
    const mine = textFrom(a.app.phoneNumberId, a.app.wabaId);
    const good = await salonHook(a.tenantId, mine, a.app.appSecret);
    expect(good.statusCode).toBe(200);
    expect(good.json()).toEqual({ ok: true, routed: 1 });
    // Bad, missing or another salon's signature; the platform's secret; a body changed after signing.
    expect((await salonHook(a.tenantId, mine, b.app.appSecret)).statusCode).toBe(401);
    expect((await salonHook(a.tenantId, mine, PLATFORM_SECRET)).statusCode).toBe(401);
    expect((await salonHook(a.tenantId, mine, "", "sha256=00")).statusCode).toBe(401);
    expect((await salonHook(a.tenantId, mine, "")).statusCode).toBe(401);
    expect((await salonHook(a.tenantId, `${mine} `, "", sign(a.app.appSecret, mine))).statusCode).toBe(401);
    // A's app, correctly signed, carrying B's or the embedded salon's number: dropped, nothing routed to them.
    for (const n of [b.app.phoneNumberId, e.phoneNumberId]) expect((await salonHook(a.tenantId, textFrom(n), a.app.appSecret)).json()).toEqual({ ok: true, routed: 0 });
    // And account events for B's account are not A's to give: only A's own account is taken.
    const wa = h.app.get(WhatsAppService);
    const raw = (p: string) => [Buffer.from(p), sign(a.app.appSecret, p), JSON.parse(p)] as const;
    expect((await wa.salonHook(a.tenantId, ...raw(templateEvent(b.app.wabaId)))).templates).toEqual([]);
    expect((await wa.salonHook(a.tenantId, ...raw(qualityEvent(e.wabaId)))).quality).toEqual([]);
    expect((await wa.salonHook(a.tenantId, ...raw(qualityEvent(a.app.wabaId)))).quality).toMatchObject([{ tenants: [a.tenantId] }]);
    // The salon in the path decides whose secret is checked: A's post sent to B's URL is refused.
    expect((await salonHook(b.tenantId, mine, a.app.appSecret)).statusCode).toBe(401);
  });

  it("the platform hook still serves Embedded Signup salons and leaves own-app salons to their own hook", async () => {
    const a = await ownSalon();
    const e = await embeddedSalon();
    expect((await platformHook(textFrom(e.phoneNumberId))).json()).toEqual({ ok: true, routed: 1 });
    // Signed with the platform's secret for A's number (the platform app may still be subscribed to A's account): dropped.
    expect((await platformHook(textFrom(a.app.phoneNumberId))).json()).toEqual({ ok: true, routed: 0 });
    const wa = h.app.get(WhatsAppService);
    const p = qualityEvent(a.app.wabaId);
    expect((await wa.hook(Buffer.from(p), sign(PLATFORM_SECRET, p), JSON.parse(p))).quality).toEqual([]);
    const pe = qualityEvent(e.wabaId);
    expect((await wa.hook(Buffer.from(pe), sign(PLATFORM_SECRET, pe), JSON.parse(pe))).quality).toMatchObject([{ tenants: [e.tenantId] }]);
  });

  it("stops at disconnect: no handshake and no posts for that salon any more", async () => {
    const a = await ownSalon();
    expect((await call(h, "DELETE", "/whatsapp/account", { token: a.token })).status).toBe(200);
    expect((await challenge(a.tenantId, a.verifyToken)).statusCode).toBe(401);
    expect((await salonHook(a.tenantId, textFrom(a.app.phoneNumberId), a.app.appSecret)).statusCode).toBe(401);
    expect(await rows("SELECT own_app_enc, access_token_enc FROM wa_accounts WHERE tenant_id = $1", [a.tenantId])).toEqual([{ own_app_enc: null, access_token_enc: null }]);
  });

  it("Meta's template review and limit changes reach an own-app salon through its own hook (the stand-in signs as its app)", async () => {
    const a = await ownSalon();
    const r = await call(h, "POST", "/dev/whatsapp/limit", { origin: null, body: { wabaId: a.app.wabaId, phoneNumberId: a.app.phoneNumberId, tier: "TIER_10K", webhook: true } });
    expect(r.body).toEqual({ ok: true, updated: 1 });
    expect((await call(h, "GET", "/whatsapp/account", { token: a.token })).body.account.messagingLimit).toBe("TIER_10K");
  });
});

describe("Flows and template uploads use the salon's own app", () => {
  it("the Flow endpoint takes the salon's app signature (not the platform's)", async () => {
    const a = await ownSalon();
    const body = JSON.stringify({ encrypted_flow_data: "x", encrypted_aes_key: "y", initial_vector: "z" });
    const flow = (secret: string) => h.app.inject({ method: "POST", url: `/api/v1/hooks/whatsapp/flow/${a.tenantId}`, headers: { "content-type": "application/json", "x-hub-signature-256": sign(secret, body) }, payload: body });
    expect((await flow(PLATFORM_SECRET)).statusCode).toBe(432);
    // Signed by the salon's app: past the signature (no Flow key yet: 421, Meta's "refresh the key" code).
    expect((await flow(a.app.appSecret)).statusCode).toBe(421);
    // An Embedded Signup salon still takes the platform's.
    const e = await embeddedSalon();
    const ef = await h.app.inject({ method: "POST", url: `/api/v1/hooks/whatsapp/flow/${e.tenantId}`, headers: { "content-type": "application/json", "x-hub-signature-256": sign(PLATFORM_SECRET, body) }, payload: body });
    expect(ef.statusCode).toBe(421);
  });

  it("a booking Flow set up on an own-app salon answers the WhatsApp app (signed by the salon's app)", async () => {
    const a = await ownSalon();
    expect((await call(h, "POST", "/whatsapp/flows/booking", { token: a.token })).status).toBe(200);
    const ping = await call(h, "POST", "/dev/whatsapp/flow", { origin: null, body: { phoneNumberId: a.app.phoneNumberId, action: "ping" } });
    expect(ping.body).toEqual({ status: 200, body: { data: { status: "active" } } });
  });

  it("the receipt template's sample PDF is uploaded to the salon's app", async () => {
    const a = await ownSalon();
    expect((await call(h, "POST", "/whatsapp/templates/payment_receipt/submit?locale=en", { token: a.token })).status).toBe(200);
    const up = (await sent(a.app.appId)).find((c) => c.method === "upload");
    expect(up?.body).toMatchObject({ file_name: "receipt-sample.pdf", file_type: "application/pdf" });
  });
});

describe("without the platform's Meta app", () => {
  let bare: Harness;
  beforeAll(async () => {
    // A live server with no META_* settings (as the live server now): Embedded Signup can't be offered. The stand-in
    // still plays Meta's Graph API here, so nothing leaves the machine.
    bare = await openHarness({ CHANNELS_MODE: "live" });
    (bare.app.get(ChannelsService) as unknown as { fetch: unknown }).fetch = fakeChannels(bare.redis);
  });
  afterAll(() => bare.close());

  it("offers and completes the own-app connection; Embedded Signup alone says it isn't set up", async () => {
    const s = await salonIn(bare);
    const v = await call(bare, "GET", "/whatsapp/account", { token: s.token });
    expect(v.body).toMatchObject({ available: false, fake: false, signup: null, account: null });
    const es = await call(bare, "POST", "/whatsapp/embedded-signup", { token: s.token, body: { code: "AQBneverIssued123", wabaId: "1000001", phoneNumberId: "2000001" } });
    expect(es.body.error).toMatchObject({ code: "WA_NOT_SET_UP" });
    const app = await bare.app.get(WhatsAppService).devOwnApp();
    const r = await connect(bare, s, form(app as OwnApp));
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ available: false, account: { connectedVia: "own_app", phoneNumberId: app.phoneNumberId } });
    // Its own webhook works with no platform app at all; the platform's doesn't.
    const verifyToken = r.body.account.ownApp.verifyToken as string;
    const ok = await bare.app.inject({ method: "GET", url: `/api/v1/hooks/whatsapp/salon/${s.tenantId}?hub.mode=subscribe&hub.challenge=5&hub.verify_token=${verifyToken}` });
    expect(ok.body).toBe("5");
    const p = textFrom(app.phoneNumberId, app.wabaId);
    const post = await bare.app.inject({ method: "POST", url: `/api/v1/hooks/whatsapp/salon/${s.tenantId}`, headers: { "content-type": "application/json", "x-hub-signature-256": sign(app.appSecret, p) }, payload: p });
    expect(post.json()).toEqual({ ok: true, routed: 1 });
    expect((await bare.app.inject({ method: "POST", url: "/api/v1/hooks/whatsapp", headers: { "content-type": "application/json", "x-hub-signature-256": sign(PLATFORM_SECRET, p) }, payload: p })).statusCode).toBe(401);
    // The Flow endpoint takes the salon's app here too.
    const fb = JSON.stringify({ encrypted_flow_data: "x", encrypted_aes_key: "y", initial_vector: "z" });
    const flow = await bare.app.inject({ method: "POST", url: `/api/v1/hooks/whatsapp/flow/${s.tenantId}`, headers: { "content-type": "application/json", "x-hub-signature-256": sign(app.appSecret, fb) }, payload: fb });
    expect(flow.statusCode).toBe(421);
  });
});
