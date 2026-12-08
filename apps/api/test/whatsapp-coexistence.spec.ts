// Phase 11: coexistence with the WhatsApp Business app (PLAN.md §2N "coexistence onboarding"; review log #73). A salon
// connects the number it already uses in the app and keeps using the app: the number isn't registered again, Meta is
// asked once each to copy the app's contacts and then its chats, and what the salon sends from the app, its past chats
// and its contacts come by webhook. Disconnecting is done in the app; Meta's account_update lets the number go here.
// CHANNELS_MODE=fake plays Meta; the webhooks are signed with the stand-in's app secret, as Meta signs them.
import { createHmac } from "node:crypto";
import { type Salon, salonIn } from "./booking-fixtures";
import { call, type Harness, openHarness } from "./support";

let h: Harness;
beforeAll(async () => {
  h = await openHarness();
});
afterAll(() => h.close());

const APP_SECRET = "fake-meta-app-secret-for-tests";
const q = async (sql: string, params: unknown[] = []) => (await h.owner.query(sql, params)).rows;
type Signup = { code: string; wabaId: string; phoneNumberId: string; displayNumber: string };
type WaSalon = Salon & Signup;
type Calls = { data: { provider: string; method: string; account: string; body: Record<string, unknown> }[] };
type Msg = { id: string; direction: string; type: string; body: string | null; status: string; attachments: Record<string, unknown>[] };
type Conv = { id: string; address: string; unread: number; botPausedUntil: string | null; clientId?: string | null };

const popup = async (coexistence = true) => (await call(h, "POST", "/dev/whatsapp/signup", { origin: null, body: { coexistence } })).body as Signup;
const sent = async (account: string) => ((await call(h, "GET", `/dev/channels?provider=whatsapp&account=${account}`)).body as Calls).data;
const view = async (s: Salon) => (await call(h, "GET", "/whatsapp/account", { token: s.token })).body;
const convs = async (s: Salon) => (await call(h, "GET", "/inbox?channel=whatsapp&status=all", { token: s.token })).body.data as Conv[];
const msgs = async (s: Salon, id: string) => (await call(h, "GET", `/inbox/${id}/messages`, { token: s.token })).body.data as Msg[];

/** A salon that connected its WhatsApp Business app number: Meta's event names the account only. */
async function appSalon(): Promise<WaSalon> {
  const s = await salonIn(h);
  const su = await popup();
  const r = await call(h, "POST", "/whatsapp/embedded-signup", { token: s.token, body: { code: su.code, wabaId: su.wabaId, coexistence: true } });
  expect(r.status).toBe(200);
  return { ...s, ...su };
}
const hook = (wabaId: string, field: string, value: Record<string, unknown>) => {
  const payload = JSON.stringify({ object: "whatsapp_business_account", entry: [{ id: wabaId, changes: [{ field, value }] }] });
  return h.app.inject({ method: "POST", url: "/api/v1/hooks/whatsapp", headers: { "content-type": "application/json", "x-hub-signature-256": `sha256=${createHmac("sha256", APP_SECRET).update(payload).digest("hex")}` }, payload });
};
const meta = (s: WaSalon) => ({ messaging_product: "whatsapp", metadata: { display_phone_number: "15550000000", phone_number_id: s.phoneNumberId } });
const secs = (d: Date) => String(Math.floor(d.getTime() / 1000));

describe("WhatsApp coexistence with the WhatsApp Business app", () => {
  it("connects without registering the number again, and asks Meta once each for the app's contacts, then its chats", async () => {
    const s = await appSalon();
    const calls = (await sent(s.phoneNumberId)).reverse();
    // No register (the number is the app's, with its own PIN); contacts first, then history.
    expect(calls.map((c) => c.method)).toEqual(["smb_app_data", "smb_app_data"]);
    expect(calls.map((c) => c.body.sync_type)).toEqual(["smb_app_state_sync", "history"]);
    expect(calls[0]!.body.messaging_product).toBe("whatsapp");

    const v = await view(s);
    expect(v.account).toMatchObject({ phoneNumberId: s.phoneNumberId, coexistence: true });
    expect(v.account.appSync).toMatchObject({
      contacts: { requestId: calls[0]!.body.request_id, error: null },
      history: { requestId: calls[1]!.body.request_id, error: null, progress: null, declined: false },
      copied: { contacts: 0, messages: 0 },
    });
    expect(Date.parse(v.account.appSync.until) - Date.now()).toBeGreaterThan(23.9 * 3_600_000);
    const [row] = await q("SELECT coexistence, access_token_enc FROM wa_accounts WHERE tenant_id = $1 AND deleted_at IS NULL", [s.tenantId]);
    expect(row.coexistence).toBe(true);
    expect((await q("SELECT diff FROM audit_logs WHERE tenant_id = $1 AND action = 'whatsapp.connect'", [s.tenantId]))[0].diff).toMatchObject({ coexistence: true });

    // Asking again asks nothing: each kind is copied once.
    const again = await call(h, "POST", "/whatsapp/account/app-sync", { token: s.token });
    expect(again.status).toBe(200);
    expect(await sent(s.phoneNumberId)).toHaveLength(2);

    // An ordinary connection is registered and has nothing to copy.
    const plain = await salonIn(h);
    const su = await popup(false);
    expect((await call(h, "POST", "/whatsapp/embedded-signup", { token: plain.token, body: { code: su.code, wabaId: su.wabaId, phoneNumberId: su.phoneNumberId } })).status).toBe(200);
    expect((await sent(su.phoneNumberId)).map((c) => c.method)).toEqual(["register"]);
    expect((await view(plain)).account).toMatchObject({ coexistence: false, appSync: null });
    const no = await call(h, "POST", "/whatsapp/account/app-sync", { token: plain.token });
    expect(no.status).toBe(400);
    expect(no.body.error.code).toBe("WA_NOT_COEXISTENCE");
    // Without coexistence, the number must be named.
    const other = await popup(false);
    const bad = await call(h, "POST", "/whatsapp/embedded-signup", { token: (await salonIn(h)).token, body: { code: other.code, wabaId: other.wabaId } });
    expect(bad.status).toBe(400);
  });

  it("keeps a refused request to ask again within 24 hours, and not after", async () => {
    const s = await appSalon();
    // As if Meta had refused the chats: asked again, it is asked once more; contacts are not asked twice.
    await q(`UPDATE wa_accounts SET app_sync = jsonb_set(app_sync, '{history}', '{"requestId": null, "at": null, "error": "Meta was busy"}') WHERE tenant_id = $1 AND deleted_at IS NULL`, [s.tenantId]);
    const before = (await sent(s.phoneNumberId)).length;
    await h.redis.del(`dev:wa:signup:appsync:${s.phoneNumberId}:history`);
    expect((await view(s)).account.appSync.history.error).toBe("Meta was busy");
    const r = await call(h, "POST", "/whatsapp/account/app-sync", { token: s.token });
    expect(r.status).toBe(200);
    expect(r.body.account.appSync.history).toMatchObject({ error: null });
    expect(r.body.account.appSync.history.requestId).toMatch(/^req_/);
    // Newest first: one new call, for the chats.
    const now = await sent(s.phoneNumberId);
    expect(now.slice(0, now.length - before).map((c) => c.body.sync_type)).toEqual(["history"]);

    // 25 hours after connecting, with the chats not asked: Meta no longer takes it.
    await q(`UPDATE wa_accounts SET app_sync = jsonb_set(jsonb_set(app_sync, '{connectedAt}', to_jsonb((now() - interval '25 hours')::text)), '{history}', '{"requestId": null, "at": null, "error": "x"}') WHERE tenant_id = $1 AND deleted_at IS NULL`, [s.tenantId]);
    const late = await call(h, "POST", "/whatsapp/account/app-sync", { token: s.token });
    expect(late.status).toBe(400);
    expect(late.body.error.code).toBe("WA_APP_SYNC_EXPIRED");
  });

  it("puts what the salon sends from the app in the chat, as the salon's, and keeps the AI out; edits and deletions follow", async () => {
    const s = await appSalon();
    const at = new Date(Date.now() - 60_000);
    const echo = (m: Record<string, unknown>) => hook(s.wabaId, "smb_message_echoes", { ...meta(s), message_echoes: [{ from: "15550000000", to: "919812345678", ...m }] });
    expect((await echo({ id: "wamid.app.1", timestamp: secs(at), type: "text", text: { body: "See you at 4!" } })).statusCode).toBe(200);
    await echo({ id: "wamid.app.1", timestamp: secs(at), type: "text", text: { body: "See you at 4!" } });
    await echo({ id: "wamid.app.2", timestamp: secs(new Date()), type: "image", image: { caption: "Our price list", mime_type: "image/jpeg", id: "123" } });

    const [c] = await convs(s);
    expect(c).toMatchObject({ address: "+919812345678", unread: 0 });
    // The salon is talking to this client in the app: the AI and the menu stay out of the chat.
    expect(Date.parse(c!.botPausedUntil!)).toBeGreaterThan(Date.now());
    let m = await msgs(s, c!.id);
    expect(m.map((x) => [x.direction, x.type, x.body, x.status])).toEqual([
      ["outbound", "text", "See you at 4!", "sent"],
      ["outbound", "image", "Our price list", "sent"],
    ]);
    const [t] = await q("SELECT created_at FROM messages WHERE provider_message_id = 'wamid.app.1' AND tenant_id = $1", [s.tenantId]);
    expect(Math.abs(t.created_at.getTime() - Number(secs(at)) * 1000)).toBeLessThan(1000);

    // Edited, then the photo deleted, in the app.
    await echo({ id: "wamid.app.3", timestamp: secs(new Date()), type: "edit", edit: { original_message_id: "wamid.app.1", message: { type: "text", text: { body: "See you at 5!" } } } });
    await echo({ id: "wamid.app.4", timestamp: secs(new Date()), type: "revoke", revoke: { original_message_id: "wamid.app.2" } });
    m = await msgs(s, c!.id);
    expect(m).toHaveLength(2);
    expect(m[0]!.body).toBe("See you at 5!");
    expect(m[1]).toMatchObject({ body: null, attachments: [{ kind: "deleted" }] });

    // Another salon's number: nothing of it here.
    const other = await appSalon();
    expect(await convs(other)).toEqual([]);
  });

  it("copies the app's past chats once, at their own times, without unread counts, and shows how far it got", async () => {
    const s = await appSalon();
    const t0 = new Date("2026-10-01T09:00:00Z");
    const t1 = new Date("2026-10-01T09:05:00Z");
    const chunk = (progress: number, messages: Array<Record<string, unknown>>) =>
      hook(s.wabaId, "history", {
        ...meta(s),
        history: [{ metadata: { phase: 0, chunk_order: 1, progress }, threads: [{ id: "919900011122", context: { wa_id: "919900011122" }, messages }] }],
      });
    await chunk(40, [
      { from: "919900011122", from_user_id: "IN.1", id: "wamid.h.1", timestamp: secs(t0), type: "text", text: { body: "Is Saturday free?" }, history_context: { status: "READ" } },
      { from: "15550000000", id: "wamid.h.2", timestamp: secs(t1), type: "text", text: { body: "Yes, 11am." }, history_context: { status: "READ" } },
    ]);
    // Meta sends a chunk again, then the rest.
    await chunk(40, [{ from: "919900011122", from_user_id: "IN.1", id: "wamid.h.1", timestamp: secs(t0), type: "text", text: { body: "Is Saturday free?" } }]);
    await chunk(100, [{ from: "15550000000", id: "wamid.h.3", timestamp: secs(new Date("2026-10-02T08:00:00Z")), type: "media_placeholder", history_context: { status: "DELIVERED" } }]);

    const [c] = await convs(s);
    expect(c).toMatchObject({ address: "+919900011122", unread: 0, botPausedUntil: null });
    const m = await msgs(s, c!.id);
    expect(m.map((x) => [x.direction, x.body, x.status])).toEqual([
      ["inbound", "Is Saturday free?", "received"],
      ["outbound", "Yes, 11am.", "read"],
      ["outbound", null, "delivered"],
    ]);
    expect(m[2]!.attachments).toEqual([{ kind: "media_placeholder" }]);
    const times = await q("SELECT provider_message_id, created_at FROM messages WHERE conversation_id = $1 ORDER BY created_at", [c!.id]);
    expect(times[0].created_at.toISOString()).toBe(t0.toISOString());
    // Old messages don't open Meta's 24-hour reply window.
    const reply = await call(h, "POST", `/inbox/${c!.id}/messages`, { token: s.token, body: { body: "Hello again" } });
    expect(reply.status).toBe(409);

    const v = await view(s);
    expect(v.account.appSync.history).toMatchObject({ progress: 100, declined: false });
    expect(v.account.appSync.copied.messages).toBe(3);

    // A salon that turned chat sharing off in the app: shown as declined.
    const off = await appSalon();
    await hook(off.wabaId, "history", { ...meta(off), history: [{ errors: [{ code: 2593109, title: "History sync is turned off by the business from the WhatsApp Business App" }] }] });
    expect((await view(off)).account.appSync.history).toMatchObject({ declined: true, progress: null });
  });

  it("makes the app's new contacts clients, without consent, and changes no client the salon has", async () => {
    const s = await appSalon();
    await q("INSERT INTO clients (tenant_id, first_name, phone_e164) VALUES ($1, 'Meera', '+919811111111')", [s.tenantId]);
    // A chat with a number before it was a contact.
    await hook(s.wabaId, "smb_message_echoes", { ...meta(s), message_echoes: [{ from: "15550000000", to: "919822222222", id: "wamid.c.1", timestamp: secs(new Date()), type: "text", text: { body: "Hi" } }] });
    const ts = secs(new Date());
    const r = await hook(s.wabaId, "smb_app_state_sync", {
      ...meta(s),
      state_sync: [
        { type: "contact", contact: { full_name: "Meera Iyer", first_name: "Meera", phone_number: "919811111111" }, action: "add", metadata: { timestamp: ts } },
        { type: "contact", contact: { full_name: "Ravi Kumar Shah", first_name: "Ravi", phone_number: "919822222222" }, action: "add", metadata: { timestamp: ts } },
        { type: "contact", contact: { phone_number: "919833333333" }, action: "remove", metadata: { timestamp: ts } },
        { type: "contact", contact: { full_name: "No number", user_id: "IN.9" }, action: "add", metadata: { timestamp: ts } },
      ],
    });
    expect(r.statusCode).toBe(200);
    const clients = await q("SELECT first_name, last_name, phone_e164, source, opt_in_whatsapp, opt_in_marketing FROM clients WHERE tenant_id = $1 ORDER BY phone_e164", [s.tenantId]);
    expect(clients).toEqual([
      { first_name: "Meera", last_name: null, phone_e164: "+919811111111", source: null, opt_in_whatsapp: false, opt_in_marketing: false },
      { first_name: "Ravi", last_name: "Kumar Shah", phone_e164: "+919822222222", source: "whatsapp_app", opt_in_whatsapp: false, opt_in_marketing: false },
    ]);
    // The chat with that number is now the new client's.
    const [ravi] = await q("SELECT id FROM clients WHERE tenant_id = $1 AND phone_e164 = '+919822222222'", [s.tenantId]);
    expect((await q("SELECT client_id FROM conversations WHERE tenant_id = $1 AND external_id = '+919822222222'", [s.tenantId]))[0].client_id).toBe(ravi.id);
    expect((await view(s)).account.appSync.copied.contacts).toBe(1);
    // Sent again: nothing new.
    await hook(s.wabaId, "smb_app_state_sync", { ...meta(s), state_sync: [{ type: "contact", contact: { full_name: "Ravi", first_name: "Ravi", phone_number: "919822222222" }, action: "add", metadata: { timestamp: ts } }] });
    expect((await q("SELECT count(*)::int AS n FROM clients WHERE tenant_id = $1", [s.tenantId]))[0].n).toBe(2);
  });

  it("lets the number go when the salon disconnects it in the app, and says why", async () => {
    const s = await appSalon();
    // Other account events change nothing.
    await hook(s.wabaId, "account_update", { event: "ACCOUNT_RECONNECTED" });
    expect((await view(s)).account).not.toBeNull();

    const r = await hook(s.wabaId, "account_update", { event: "PARTNER_REMOVED", disconnection_info: { reason: "ACCOUNT_DISCONNECTED", initiated_by: "BUSINESS_USER" } });
    expect(r.statusCode).toBe(200);
    const v = await view(s);
    expect(v.account).toBeNull();
    expect(v.appDisconnected).toMatchObject({ reason: "ACCOUNT_DISCONNECTED" });
    const [row] = await q("SELECT status, access_token_enc, disconnect_reason FROM wa_accounts WHERE tenant_id = $1", [s.tenantId]);
    expect(row).toEqual({ status: "disconnected", access_token_enc: null, disconnect_reason: "ACCOUNT_DISCONNECTED" });
    expect((await q("SELECT diff FROM audit_logs WHERE tenant_id = $1 AND action = 'whatsapp.disconnect'", [s.tenantId]))[0].diff).toMatchObject({ source: "whatsapp_business_app", event: "PARTNER_REMOVED" });

    // Connected again from the app: the old notice goes.
    const su = await popup();
    await h.redis.set(`dev:wa:signup:${su.code}`, JSON.stringify({ ...su, wabaId: s.wabaId, phoneNumberId: s.phoneNumberId, coexistence: true }), "EX", 300);
    expect((await call(h, "POST", "/whatsapp/embedded-signup", { token: s.token, body: { code: su.code, wabaId: s.wabaId, coexistence: true } })).status).toBe(200);
    const back = await view(s);
    expect(back.account).toMatchObject({ phoneNumberId: s.phoneNumberId, coexistence: true });
    expect(back.appDisconnected).toBeNull();
  });
});
