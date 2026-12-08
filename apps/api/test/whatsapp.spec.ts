// Phase 11: a salon connects its own WhatsApp number through Meta's Embedded Signup (PLAN.md review log #54). With
// CHANNELS_MODE=fake the stand-in plays Meta: POST /dev/whatsapp/signup is what the popup would hand back, and the
// Graph API answers as its reference shows. The webhook is one URL for every salon, let in by the app secret only.
import { createHmac } from "node:crypto";
import { call, type Harness, openHarness, register as signUp } from "./support";

let h: Harness;
beforeAll(async () => {
  h = await openHarness();
});
afterAll(() => h.close());

const APP_SECRET = "fake-meta-app-secret-for-tests";
type Signup = { code: string; wabaId: string; phoneNumberId: string; displayNumber: string };
type Calls = { data: { provider: string; method: string; account: string; body: Record<string, unknown> }[] };
const popup = async (displayNumber?: string) => (await call(h, "POST", "/dev/whatsapp/signup", { origin: null, body: displayNumber ? { displayNumber } : {} })).body as Signup;
const sent = async (account: string) => ((await call(h, "GET", `/dev/channels?provider=whatsapp&account=${account}`)).body as Calls).data;
async function register(hh: Harness) {
  const o = await signUp(hh);
  const r = await hh.owner.query("SELECT m.tenant_id FROM memberships m JOIN users u ON u.id = m.user_id WHERE u.email = $1", [o.email]);
  return { ...o, tenantId: r.rows[0].tenant_id as string };
}
const hook = (payload: string, secret = APP_SECRET, sig?: string) =>
  h.app.inject({
    method: "POST",
    url: "/api/v1/hooks/whatsapp",
    headers: { "content-type": "application/json", "x-hub-signature-256": sig ?? `sha256=${createHmac("sha256", secret).update(payload).digest("hex")}` },
    payload,
  });
const textFrom = (phoneNumberId: string, body = "Hi, can I book Friday?") =>
  JSON.stringify({
    object: "whatsapp_business_account",
    entry: [{ id: "1", changes: [{ field: "messages", value: { messaging_product: "whatsapp", metadata: { display_phone_number: "15550783881", phone_number_id: phoneNumberId }, contacts: [{ profile: { name: "Asha" }, wa_id: "16505551234", user_id: "US.1" }], messages: [{ from: "16505551234", from_user_id: "US.1", id: `wamid.${Math.random()}`, timestamp: "1749416383", type: "text", text: { body } }] } }] }],
  });

describe("WhatsApp Embedded Signup", () => {
  it("connects a salon's number: code exchanged, app subscribed, number registered, token and PIN kept encrypted", async () => {
    const o = await register(h);
    const before = await call(h, "GET", "/whatsapp/account", { token: o.token });
    expect(before.body).toEqual({ available: true, fake: true, signup: { appId: "100000000000001", configId: "200000000000002", graphVersion: "v25.0" }, account: null, appDisconnected: null });

    const s = await popup("+1 416-555-0142");
    const r = await call(h, "POST", "/whatsapp/embedded-signup", { token: o.token, body: { code: s.code, wabaId: s.wabaId, phoneNumberId: s.phoneNumberId } });
    expect(r.status).toBe(200);
    expect(r.body.account).toMatchObject({ wabaId: s.wabaId, phoneNumberId: s.phoneNumberId, displayNumber: "+1 416-555-0142", qualityRating: "GREEN" });
    expect(JSON.stringify(r.body)).not.toContain("EAAfake");

    // Meta was called in order: the code, the webhooks subscription, the registration with a 6-digit PIN.
    const calls = [...(await sent(s.wabaId)), ...(await sent(s.phoneNumberId))].reverse();
    expect(calls.map((c) => c.method).sort()).toEqual(["oauth/access_token", "register", "subscribed_apps"]);
    expect(calls.find((c) => c.method === "register")!.body).toEqual({ messaging_product: "whatsapp", pinLength: 6 });
    expect(calls.find((c) => c.method === "oauth/access_token")!.body).toEqual({ client_id: "100000000000001" });

    const row = await h.owner.query("SELECT access_token_enc, status, connected_via FROM wa_accounts WHERE tenant_id = $1 AND deleted_at IS NULL", [o.tenantId]);
    expect(row.rows).toHaveLength(1);
    expect(row.rows[0]).toMatchObject({ status: "connected", connected_via: "embedded_signup" });
    expect(row.rows[0].access_token_enc).not.toContain("EAAfake");
    const audit = await h.owner.query("SELECT action, diff FROM audit_logs WHERE tenant_id = $1 AND entity = 'wa_account'", [o.tenantId]);
    expect(audit.rows).toEqual([{ action: "whatsapp.connect", diff: { wabaId: s.wabaId, phoneNumberId: s.phoneNumberId, number: "+1 416-555-0142" } }]);

    // A code works once (Meta: 5 minutes, once).
    const again = await call(h, "POST", "/whatsapp/embedded-signup", { token: o.token, body: { code: s.code, wabaId: s.wabaId, phoneNumberId: s.phoneNumberId } });
    expect(again.status).toBe(400);
    expect(again.body.error).toMatchObject({ code: "WA_SIGNUP_EXPIRED" });

    // A new number replaces the old one (one per salon); disconnecting drops it; the same number can come back.
    const s2 = await popup();
    await call(h, "POST", "/whatsapp/embedded-signup", { token: o.token, body: { code: s2.code, wabaId: s2.wabaId, phoneNumberId: s2.phoneNumberId } });
    const live = await h.owner.query("SELECT phone_number_id FROM wa_accounts WHERE tenant_id = $1 AND deleted_at IS NULL", [o.tenantId]);
    expect(live.rows).toEqual([{ phone_number_id: s2.phoneNumberId }]);
    const off = await call(h, "DELETE", "/whatsapp/account", { token: o.token });
    expect(off.body.account).toBeNull();
    expect((await call(h, "DELETE", "/whatsapp/account", { token: o.token })).status).toBe(404);
    // The same number again (Meta hands back the same ids): its row comes back, no second one.
    const back = await popup();
    await h.redis.set(`dev:wa:signup:${back.code}`, JSON.stringify({ ...back, wabaId: s2.wabaId, phoneNumberId: s2.phoneNumberId, displayNumber: s2.displayNumber }), "EX", 300);
    const reuse = await call(h, "POST", "/whatsapp/embedded-signup", { token: o.token, body: { code: back.code, wabaId: s2.wabaId, phoneNumberId: s2.phoneNumberId } });
    expect(reuse.status).toBe(200);
    const rows = await h.owner.query("SELECT phone_number_id, deleted_at IS NULL AS live FROM wa_accounts WHERE tenant_id = $1 ORDER BY created_at", [o.tenantId]);
    expect(rows.rows).toEqual([
      { phone_number_id: s.phoneNumberId, live: false },
      { phone_number_id: s2.phoneNumberId, live: true },
    ]);
    // A number that isn't in the account the salon connected is refused.
    const wrong = await popup();
    const nf = await call(h, "POST", "/whatsapp/embedded-signup", { token: o.token, body: { code: wrong.code, wabaId: wrong.wabaId, phoneNumberId: s.phoneNumberId } });
    expect(nf.body.error).toMatchObject({ code: "WA_NUMBER_NOT_FOUND" });
  });

  it("refuses bad input, other roles, and a number another salon has", async () => {
    const o = await register(h);
    const bad = await call(h, "POST", "/whatsapp/embedded-signup", { token: o.token, body: { code: "short", wabaId: "abc", phoneNumberId: "1" } });
    expect(bad.status).toBe(400);
    expect(bad.body.error.code).toBe("VALIDATION_ERROR");
    const unknown = await call(h, "POST", "/whatsapp/embedded-signup", { token: o.token, body: { code: "AQBneverIssued123", wabaId: "1000001", phoneNumberId: "2000001" } });
    expect(unknown.body.error).toMatchObject({ code: "WA_SIGNUP_EXPIRED" });
    expect((await call(h, "GET", "/whatsapp/account")).status).toBe(401);

    const s = await popup();
    expect((await call(h, "POST", "/whatsapp/embedded-signup", { token: o.token, body: { code: s.code, wabaId: s.wabaId, phoneNumberId: s.phoneNumberId } })).status).toBe(200);
    // Another salon somehow gets a code for the same number: refused, the first keeps it.
    const other = await register(h);
    const dup = (await call(h, "POST", "/dev/whatsapp/signup", { origin: null, body: {} })).body as Signup;
    await h.redis.set(`dev:wa:signup:${dup.code}`, JSON.stringify({ ...dup, wabaId: s.wabaId, phoneNumberId: s.phoneNumberId, displayNumber: s.displayNumber }), "EX", 300);
    const taken = await call(h, "POST", "/whatsapp/embedded-signup", { token: other.token, body: { code: dup.code, wabaId: s.wabaId, phoneNumberId: s.phoneNumberId } });
    expect(taken.status).toBe(409);
    expect(taken.body.error).toMatchObject({ code: "WA_NUMBER_TAKEN" });
  });

  it("Meta's webhook: handshake with the verify token, posts only with the app secret, routed by number to its salon", async () => {
    const ok = await h.app.inject({ method: "GET", url: "/api/v1/hooks/whatsapp?hub.mode=subscribe&hub.challenge=1158201444&hub.verify_token=fake-whatsapp-verify-token" });
    expect(ok.statusCode).toBe(200);
    expect(ok.body).toBe("1158201444");
    const wrongTok = await h.app.inject({ method: "GET", url: "/api/v1/hooks/whatsapp?hub.mode=subscribe&hub.challenge=1&hub.verify_token=wrong" });
    expect(wrongTok.statusCode).toBe(401);

    const o = await register(h);
    const s = await popup();
    await call(h, "POST", "/whatsapp/embedded-signup", { token: o.token, body: { code: s.code, wabaId: s.wabaId, phoneNumberId: s.phoneNumberId } });
    const p = textFrom(s.phoneNumberId);
    const good = await hook(p);
    expect(good.statusCode).toBe(200);
    expect(good.json()).toEqual({ ok: true, routed: 1 });
    expect((await hook(p, "another-app-secret")).statusCode).toBe(401);
    expect((await hook(p, APP_SECRET, "sha256=00")).statusCode).toBe(401);
    expect((await hook(`${p} `, APP_SECRET, `sha256=${createHmac("sha256", APP_SECRET).update(p).digest("hex")}`)).statusCode).toBe(401);
    // A number no salon has (or a disconnected one) is acknowledged and dropped.
    expect((await hook(textFrom("29999999999"))).json()).toEqual({ ok: true, routed: 0 });
    await call(h, "DELETE", "/whatsapp/account", { token: o.token });
    expect((await hook(textFrom(s.phoneNumberId))).json()).toEqual({ ok: true, routed: 0 });
  });
});
