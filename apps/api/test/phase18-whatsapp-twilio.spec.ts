// Phase 18E: WhatsApp through the salon's own Twilio account. Instead of Meta, a salon connects its Twilio Account SID
// and Auth Token (or reuses its texts' Twilio account, server-side) and its WhatsApp sender. One provider at a time.
// Messages go as free text inside the 24 hours after the client last wrote, else as the event's mapped Content
// template; without one, the message goes another way (a text), as with a Meta template that isn't approved. Twilio
// posts incoming messages and status callbacks to POST /api/v1/hooks/whatsapp-twilio/:tenantId, signed with the
// salon's auth token. CHANNELS_MODE=fake plays Twilio (and Meta), AI_MODE=fake the model.
import { createHmac, randomBytes } from "node:crypto";
import { Logger } from "@nestjs/common";
import { twilioDownloadMedia, twilioSignature } from "@salon/channels";
import { withTenant } from "@salon/db";
import { MESSAGING_RULES_DEFAULTS, type MessagingRules } from "@salon/shared";
import { at, nextWeekday, type Salon, salonIn } from "./booking-fixtures";
import { call, type Harness, openHarness } from "./support";
import { FAKE_TWILIO_MEDIA } from "../src/modules/channels/fake";
import { NotifyService } from "../src/modules/messaging/notify.service";
import { WhatsAppService } from "../src/modules/whatsapp/whatsapp.service";

let h: Harness;
beforeAll(async () => {
  h = await openHarness();
});
afterAll(() => h.close());

const TUESDAY = nextWeekday(2);
const q = async (sql: string, params: unknown[] = []) => (await h.owner.query(sql, params)).rows;
const SID = () => `AC${randomBytes(16).toString("hex")}`;
const TOKEN = () => randomBytes(16).toString("hex");
const HX = () => `HX${randomBytes(16).toString("hex")}`;
const MSG = () => `SM${randomBytes(16).toString("hex")}`;
let n = 0;
const phone = () => `+1416${String(Date.now() % 100_000).padStart(5, "0")}${String(++n % 100).padStart(2, "0")}`;
const SENDER = "+14165550199";

type TwSalon = Salon & { sid: string; authToken: string };
type Sent = { method: string; account: string; body: Record<string, string> };
type Log = { id: string; event: string; channel: string; recipient: string; status: string; error: string | null; payload: Record<string, unknown> | null; provider_id: string | null };

/** What the stand-in Twilio got for this account: WhatsApp messages only (To whatsapp:…), oldest first. */
const waSent = async (s: TwSalon) =>
  ((await call(h, "GET", `/dev/channels?provider=twilio&account=${s.sid}`)).body as { data: Sent[] }).data.filter((c) => String(c.body.To ?? "").startsWith("whatsapp:")).reverse();
const logOf = (s: Salon, appointmentId: string) =>
  q("SELECT id, event, channel, recipient, status, error, payload, provider_id FROM notification_log WHERE tenant_id = $1 AND appointment_id = $2 ORDER BY created_at, channel", [s.tenantId, appointmentId]) as Promise<Log[]>;
async function settledWhere(sql: string, params: unknown[]) {
  for (let i = 0; i < 100 && (await q(sql, params)).some((l) => l.status === "queued"); i++) await new Promise((r) => setTimeout(r, 50));
  return q(sql, params);
}
const settled = async (s: Salon, id: string) => {
  await settledWhere("SELECT status FROM notification_log WHERE tenant_id = $1 AND appointment_id = $2", [s.tenantId, id]);
  return logOf(s, id);
};
const hookUrl = (tenantId: string) => `http://api.test/api/v1/hooks/whatsapp-twilio/${tenantId}`;
/** Twilio's POST, signed with `authToken` over the URL Twilio was given (the salon's own by default). */
const post = (tenantId: string, params: Record<string, string>, authToken: string | null, url = hookUrl(tenantId)) =>
  h.app.inject({
    method: "POST",
    url: `/api/v1/hooks/whatsapp-twilio/${tenantId}`,
    headers: { "content-type": "application/x-www-form-urlencoded", ...(authToken ? { "x-twilio-signature": twilioSignature(authToken, url, params) } : {}) },
    payload: new URLSearchParams(params).toString(),
  });
const incoming = (s: TwSalon, from: string, extra: Record<string, string>) =>
  post(s.tenantId, { AccountSid: s.sid, MessageSid: MSG(), From: `whatsapp:${from}`, To: `whatsapp:${SENDER}`, ProfileName: "Maya", WaId: from.slice(1), NumMedia: "0", SmsStatus: "received", ...extra }, s.authToken);
const statusCb = (s: TwSalon, sid: string, status: string, extra: Record<string, string> = {}) =>
  post(s.tenantId, { AccountSid: s.sid, MessageSid: sid, SmsSid: sid, MessageStatus: status, SmsStatus: status, From: `whatsapp:${SENDER}`, ...extra }, s.authToken);

/** A salon with WhatsApp through its own Twilio account. */
async function twSalon(): Promise<TwSalon> {
  const s = await salonIn(h);
  const sid = SID();
  const authToken = TOKEN();
  const r = await call(h, "PUT", "/whatsapp/twilio", { token: s.token, body: { accountSid: sid, authToken, from: SENDER } });
  expect(r.status).toBe(200);
  return { ...s, sid, authToken };
}
async function client(s: Salon, body: Record<string, unknown>) {
  const r = await call(h, "POST", "/clients", { token: s.token, body: { firstName: "Maya", lastName: "Patel", ...body } });
  if (r.status !== 201) throw new Error(`client: ${r.status} ${JSON.stringify(r.body)}`);
  return r.body.id as string;
}
async function book(s: Salon, clientId: string, startsAt = at(TUESDAY, "10:00")) {
  const r = await call(h, "POST", "/appointments", { token: s.token, body: { serviceIds: [s.svc.cut], staffId: s.staff[0], startsAt, clientId } });
  if (r.status !== 201) throw new Error(`book: ${r.status} ${JSON.stringify(r.body)}`);
  return r.body.id as string;
}
const metaSignup = async (s: Salon) => {
  const su = (await call(h, "POST", "/dev/whatsapp/signup", { origin: null, body: {} })).body as { code: string; wabaId: string; phoneNumberId: string };
  return call(h, "POST", "/whatsapp/embedded-signup", { token: s.token, body: su });
};

describe("connecting WhatsApp through Twilio", () => {
  it("checks the keys with Twilio: bad keys, a wrong shape and an unknown Messaging Service are refused and nothing is kept", async () => {
    const s = await salonIn(h);
    const before = await call(h, "GET", "/whatsapp/twilio", { token: s.token });
    expect(before.status).toBe(200);
    expect(before.body).toMatchObject({ fake: true, connected: false, account: null, from: null, smsTwilio: false, metaConnected: false, content: {}, inboundUrl: hookUrl(s.tenantId) });
    expect(before.body.events.find((e: { event: string }) => e.event === "booking_confirmed")).toEqual({ event: "booking_confirmed", audience: "client", words: ["first_name", "client_name", "salon", "service", "staff", "date", "time", "address"] });

    // Twilio answers 401 to wrong keys (the stand-in: an all-zero auth token).
    const bad = await call(h, "PUT", "/whatsapp/twilio", { token: s.token, body: { accountSid: SID(), authToken: "0".repeat(32), from: SENDER } });
    expect(bad.status).toBe(400);
    expect(bad.body.error).toMatchObject({ code: "CHANNEL_REJECTED", message: "Twilio didn't accept these keys. Check the Account SID and Auth Token." });
    const shape = await call(h, "PUT", "/whatsapp/twilio", { token: s.token, body: { accountSid: "AC123", authToken: TOKEN(), from: "4165550199" } });
    expect(shape.status).toBe(400);
    expect(Object.keys(shape.body.error.fields).sort()).toEqual(["accountSid", "from"]);
    const missing = await call(h, "PUT", "/whatsapp/twilio", { token: s.token, body: { from: SENDER } });
    expect(missing.body.error.fields).toMatchObject({ accountSid: ["Required"], authToken: ["Required"] });
    const mg = await call(h, "PUT", "/whatsapp/twilio", { token: s.token, body: { accountSid: SID(), authToken: TOKEN(), from: `MG${"0".repeat(32)}` } });
    expect(mg.status).toBe(400);
    expect(mg.body.error.fields.from).toEqual(["Twilio has no Messaging Service with this SID on the account."]);
    expect(await q("SELECT id FROM channel_accounts WHERE tenant_id = $1", [s.tenantId])).toEqual([]);

    // A known Messaging Service is a sender too.
    const good = await call(h, "PUT", "/whatsapp/twilio", { token: s.token, body: { accountSid: SID(), authToken: TOKEN(), from: `MG${randomBytes(16).toString("hex")}` } });
    expect(good.status).toBe(200);
    expect(good.body).toMatchObject({ connected: true, from: expect.stringMatching(/^MG/) });
  });

  it("reuses the texts' Twilio account without the token ever reaching the browser; secrets never in answers or the audit log", async () => {
    const s = await salonIn(h);
    // No texts' Twilio account yet: nothing to reuse.
    const none = await call(h, "PUT", "/whatsapp/twilio", { token: s.token, body: { reuseSms: true, from: SENDER } });
    expect(none.status).toBe(400);
    expect(none.body.error.fields.reuseSms).toBeDefined();
    const sid = SID();
    const authToken = TOKEN();
    expect((await call(h, "PUT", "/channels/sms", { token: s.token, body: { channel: "sms", provider: "twilio", accountSid: sid, authToken, from: "+16475550123" } })).status).toBe(200);
    const v = await call(h, "GET", "/whatsapp/twilio", { token: s.token });
    expect(v.body.smsTwilio).toBe(true);
    // Keys and reuse don't go together.
    expect((await call(h, "PUT", "/whatsapp/twilio", { token: s.token, body: { reuseSms: true, accountSid: sid, from: SENDER } })).status).toBe(400);
    const r = await call(h, "PUT", "/whatsapp/twilio", { token: s.token, body: { reuseSms: true, from: SENDER } });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ connected: true, account: `AC…${sid.slice(-4)}`, from: SENDER });
    expect(JSON.stringify(r.body)).not.toContain(authToken);
    expect(JSON.stringify(r.body)).not.toContain(sid);
    const rows = await q("SELECT config_enc FROM channel_accounts WHERE tenant_id = $1 AND channel = 'whatsapp' AND deleted_at IS NULL", [s.tenantId]);
    expect(rows).toHaveLength(1);
    expect(rows[0].config_enc).not.toContain(authToken);
    expect(rows[0].config_enc).not.toContain(sid);
    const audit = await q("SELECT action, diff FROM audit_logs WHERE tenant_id = $1 AND action LIKE 'whatsapp.twilio%'", [s.tenantId]);
    expect(audit).toEqual([{ action: "whatsapp.twilio.connect", diff: { provider: "twilio", account: `AC…${sid.slice(-4)}`, from: SENDER, reusedSms: true } }]);
    expect(JSON.stringify(await q("SELECT diff FROM audit_logs WHERE tenant_id = $1", [s.tenantId]))).not.toContain(authToken);

    // The test message goes through the same account (the SMS one), to WhatsApp.
    const t = await call(h, "POST", "/whatsapp/twilio/test", { token: s.token, body: { to: "+14165550100" } });
    expect(t.status).toBe(200);
    expect(t.body.providerId).toMatch(/^SM[0-9a-f]{32}$/);
    const msg = (await waSent({ ...s, sid, authToken })).at(-1)!;
    expect(msg.body).toMatchObject({ To: "whatsapp:+14165550100", From: `whatsapp:${SENDER}`, StatusCallback: hookUrl(s.tenantId) });
    expect(msg.body.Body).toMatch(/this test shows WhatsApp messages to your clients will come from this sender\.$/);
    expect(JSON.stringify(t.body)).not.toContain(authToken);
  });

  it("one provider at a time: switching between Meta and Twilio is explicit", async () => {
    const s = await salonIn(h);
    expect((await metaSignup(s)).status).toBe(200);
    const refused = await call(h, "PUT", "/whatsapp/twilio", { token: s.token, body: { accountSid: SID(), authToken: TOKEN(), from: SENDER } });
    expect(refused.status).toBe(409);
    expect(refused.body.error.code).toBe("WA_PROVIDER_ACTIVE");
    expect((await call(h, "GET", "/whatsapp/twilio", { token: s.token })).body).toMatchObject({ connected: false, metaConnected: true });
    expect((await call(h, "DELETE", "/whatsapp/account", { token: s.token })).status).toBe(200);
    expect((await call(h, "PUT", "/whatsapp/twilio", { token: s.token, body: { accountSid: SID(), authToken: TOKEN(), from: SENDER } })).status).toBe(200);
    // Now Meta waits for Twilio to be disconnected.
    const meta = await metaSignup(s);
    expect(meta.status).toBe(409);
    expect(meta.body.error.code).toBe("WA_PROVIDER_ACTIVE");
    expect((await call(h, "GET", "/whatsapp/account", { token: s.token })).body.account).toBeNull();
    expect((await call(h, "DELETE", "/whatsapp/twilio", { token: s.token })).status).toBe(200);
    expect((await call(h, "DELETE", "/whatsapp/twilio", { token: s.token })).status).toBe(404);
    expect((await metaSignup(s)).status).toBe(200);
    expect(await q("SELECT count(*)::int AS n FROM channel_accounts WHERE tenant_id = $1 AND channel = 'whatsapp' AND deleted_at IS NULL", [s.tenantId])).toEqual([{ n: 0 }]);
  });
});

describe("sending through Twilio", () => {
  it("outside the 24 hours: the mapped Content template with its variables; inside: free text; no mapping outside: a text instead", async () => {
    const s = await twSalon();
    const contentSid = HX();
    // A word the event doesn't have, an unknown event, a bad SID: refused.
    expect((await call(h, "PUT", "/whatsapp/twilio/content", { token: s.token, body: { content: { booking_confirmed: { contentSid, variables: ["minutes"] } } } })).status).toBe(400);
    expect((await call(h, "PUT", "/whatsapp/twilio/content", { token: s.token, body: { content: { nope: { contentSid, variables: [] } } } })).status).toBe(400);
    expect((await call(h, "PUT", "/whatsapp/twilio/content", { token: s.token, body: { content: { booking_confirmed: { contentSid: "HX1", variables: [] } } } })).status).toBe(400);
    const saved = await call(h, "PUT", "/whatsapp/twilio/content", { token: s.token, body: { content: { booking_confirmed: { contentSid, variables: ["first_name", "time"] } } } });
    expect(saved.status).toBe(200);
    expect(saved.body.content).toEqual({ booking_confirmed: { contentSid, variables: ["first_name", "time"] } });

    // A client who never wrote: outside the 24 hours, so the Content template.
    const quiet = phone();
    const a1 = await book(s, await client(s, { phone: quiet, optInWhatsapp: true }));
    let log = await settled(s, a1);
    expect(log.map((l) => [l.event, l.channel, l.status])).toEqual([["booking_confirmed", "whatsapp", "sent"]]);
    expect(log[0]!.payload).toMatchObject({ template: contentSid, params: ["Maya", "10:00 am"], buttons: [] });
    let msg = (await waSent(s)).at(-1)!;
    expect(msg.body).toMatchObject({ To: `whatsapp:${quiet}`, From: `whatsapp:${SENDER}`, ContentSid: contentSid, StatusCallback: hookUrl(s.tenantId) });
    expect(JSON.parse(msg.body.ContentVariables!)).toEqual({ 1: "Maya", 2: "10:00 am" });
    expect(msg.body.Body).toBeUndefined();
    expect(log[0]!.provider_id).toBe((await q("SELECT provider_id FROM notification_log WHERE id = $1", [log[0]!.id]))[0].provider_id);

    // A move has no Content template: outside the 24 hours it falls back to a text, as without an approved Meta template.
    expect((await call(h, "PATCH", `/appointments/${a1}/move`, { token: s.token, body: { startsAt: at(TUESDAY, "11:00") } })).status).toBe(200);
    log = await settled(s, a1);
    expect(log.find((l) => l.event === "booking_rescheduled")!.channel).toBe("sms");

    // A client who wrote a moment ago: inside the 24 hours, the words go as free text, mapped or not.
    const chatty = phone();
    const c2 = await client(s, { phone: chatty, optInWhatsapp: true });
    expect((await incoming(s, chatty, { Body: "Hello, can I book?" })).statusCode).toBe(200);
    const a2 = await book(s, c2, at(TUESDAY, "14:00"));
    log = await settled(s, a2);
    expect(log.map((l) => [l.event, l.channel, l.status])).toEqual([["booking_confirmed", "whatsapp", "sent"]]);
    msg = (await waSent(s)).at(-1)!;
    expect(msg.body.To).toBe(`whatsapp:${chatty}`);
    expect(msg.body.ContentSid).toBeUndefined();
    expect(msg.body.Body).toMatch(/^Hi Maya, your appointment at .+ is confirmed/);
    expect((await call(h, "PATCH", `/appointments/${a2}/move`, { token: s.token, body: { startsAt: at(TUESDAY, "15:00") } })).status).toBe(200);
    log = await settled(s, a2);
    const moved = log.find((l) => l.event === "booking_rescheduled")!;
    expect([moved.channel, moved.status]).toEqual(["whatsapp", "sent"]);
    expect((await waSent(s)).at(-1)!.body.Body).toMatch(/3:00 pm/);

    // No opt-in: a text, as with Meta.
    const a3 = await book(s, await client(s, { phone: phone() }), at(TUESDAY, "16:00"));
    expect((await settled(s, a3)).map((l) => l.channel)).toEqual(["sms"]);
  });

  it("status callbacks move the log like Meta's statuses: forward only, failed with Twilio's error code", async () => {
    const s = await twSalon();
    await call(h, "PUT", "/whatsapp/twilio/content", { token: s.token, body: { content: { booking_confirmed: { contentSid: HX(), variables: ["first_name"] } } } });
    const id = await book(s, await client(s, { phone: phone(), optInWhatsapp: true }));
    const sid = (await settled(s, id))[0]!.provider_id!;
    expect(sid).toMatch(/^SM/);
    const st = async () => (await logOf(s, id))[0]!;
    expect((await statusCb(s, sid, "delivered")).statusCode).toBe(200);
    expect((await st()).status).toBe("delivered");
    await statusCb(s, sid, "read");
    await statusCb(s, sid, "delivered");
    expect((await st()).status).toBe("read");
    // Another salon's (correctly signed) callback can't touch it.
    const other = await twSalon();
    await statusCb(other, sid, "failed", { ErrorCode: "30008" });
    expect((await st()).status).toBe("read");

    const id2 = await book(s, await client(s, { phone: phone(), optInWhatsapp: true }), at(TUESDAY, "16:00"));
    const sid2 = (await settled(s, id2))[0]!.provider_id!;
    await statusCb(s, sid2, "undelivered", { ErrorCode: "63016" });
    expect((await logOf(s, id2))[0]).toMatchObject({ status: "failed", error: "Undelivered (WhatsApp 63016)" });
  });

  it("the test message is limited to 10 an hour per salon", async () => {
    const s = await twSalon();
    for (let i = 0; i < 10; i++) expect((await call(h, "POST", "/whatsapp/twilio/test", { token: s.token, body: { to: "+14165550100" } })).status).toBe(200);
    expect((await call(h, "POST", "/whatsapp/twilio/test", { token: s.token, body: { to: "+14165550100" } })).status).toBe(429);
    // Not connected: refused.
    const t = await salonIn(h);
    expect((await call(h, "POST", "/whatsapp/twilio/test", { token: t.token, body: { to: "+14165550100" } })).status).toBe(409);
  });
});

describe("Twilio's webhook", () => {
  it("lets in only this salon's signature over this exact URL; another salon's token can't post into it", async () => {
    const a = await twSalon();
    const b = await twSalon();
    const from = phone();
    const params = { AccountSid: a.sid, MessageSid: MSG(), From: `whatsapp:${from}`, To: `whatsapp:${SENDER}`, Body: "hi", NumMedia: "0" };
    expect((await post(a.tenantId, params, null)).statusCode).toBe(401);
    expect((await post(a.tenantId, params, TOKEN())).statusCode).toBe(401);
    // Signed over another URL (B's) with A's token, or A's token on B's hook: refused.
    expect((await post(a.tenantId, params, a.authToken, hookUrl(b.tenantId))).statusCode).toBe(401);
    expect((await post(b.tenantId, params, a.authToken)).statusCode).toBe(401);
    expect((await post(b.tenantId, params, a.authToken, hookUrl(b.tenantId))).statusCode).toBe(401);
    expect((await post("not-a-salon", params, a.authToken)).statusCode).toBe(401);
    expect(await q("SELECT id FROM conversations WHERE tenant_id = $1", [b.tenantId])).toEqual([]);
    // A disconnected salon's hook lets nothing in.
    const ok = await post(a.tenantId, params, a.authToken);
    expect(ok.statusCode).toBe(200);
    expect(ok.headers["content-type"]).toMatch(/^text\/xml/);
    expect(ok.body).toBe('<?xml version="1.0" encoding="UTF-8"?><Response></Response>');
    await call(h, "DELETE", "/whatsapp/twilio", { token: a.token });
    expect((await post(a.tenantId, { ...params, MessageSid: MSG() }, a.authToken)).statusCode).toBe(401);
  });

  it("a client's message lands in the Inbox as a WhatsApp conversation (one per number, kept once), with photos and voice notes by their Twilio media link", async () => {
    const s = await twSalon();
    const from = phone();
    const clientId = await client(s, { phone: from });
    const sid = MSG();
    for (let i = 0; i < 2; i++) expect((await incoming(s, from, { MessageSid: sid, Body: "Do you have time on Friday?" })).statusCode).toBe(200);
    const media = `https://api.twilio.com/2010-04-01/Accounts/${s.sid}/Messages/MM${randomBytes(16).toString("hex")}/Media/ME${randomBytes(16).toString("hex")}`;
    const foreign = `https://api.twilio.com/2010-04-01/Accounts/${SID()}/Messages/MM${randomBytes(16).toString("hex")}/Media/ME${randomBytes(16).toString("hex")}`;
    await incoming(s, from, { NumMedia: "1", MediaUrl0: media, MediaContentType0: "image/jpeg", Body: "" });
    await incoming(s, from, { NumMedia: "1", MediaUrl0: foreign, MediaContentType0: "audio/ogg", Body: "" });
    await incoming(s, from, { NumMedia: "1", MediaUrl0: "http://169.254.169.254/latest", MediaContentType0: "image/png", Body: "" });
    const conv = await q("SELECT id, channel, external_id, client_id, contact_name FROM conversations WHERE tenant_id = $1", [s.tenantId]);
    expect(conv).toEqual([{ id: expect.any(String), channel: "whatsapp", external_id: from, client_id: clientId, contact_name: "Maya" }]);
    const msgs = await q("SELECT type, body, attachments FROM messages WHERE conversation_id = $1 AND direction = 'inbound' ORDER BY created_at", [conv[0].id]);
    expect(msgs).toEqual([
      { type: "text", body: "Do you have time on Friday?", attachments: [] },
      { type: "image", body: null, attachments: [{ kind: "image", mediaId: media, mimeType: "image/jpeg", filename: null }] },
      // Not this account's media: kept as what it was, never fetched.
      { type: "audio", body: null, attachments: [{ kind: "audio" }] },
      { type: "image", body: null, attachments: [{ kind: "image" }] },
    ]);
    // The Inbox's 24 hours are open for a reply, which goes back through Twilio as free text.
    const list = await call(h, "GET", "/inbox?channel=whatsapp&status=all", { token: s.token });
    expect(list.body.data[0]).toMatchObject({ channel: "whatsapp", address: from, replyUntil: expect.any(String) });
    expect((await call(h, "POST", `/inbox/${conv[0].id}/messages`, { token: s.token, body: { body: "Yes, 3pm works" } })).status).toBe(201);
    await settledWhere("SELECT status FROM notification_log WHERE tenant_id = $1 AND event = 'inbox_reply'", [s.tenantId]);
    expect((await waSent(s)).at(-1)!.body).toMatchObject({ To: `whatsapp:${from}`, Body: "Yes, 3pm works" });

    // The file itself: fetched with the account's keys only, and only this account's media.
    const wa = h.app.get(WhatsAppService);
    await h.redis.set(FAKE_TWILIO_MEDIA + media, JSON.stringify({ mimeType: "image/jpeg", base64: Buffer.from("jpegbytes").toString("base64") }), "EX", 600);
    const file = await wa.downloadMedia(s.tenantId, media);
    expect([Buffer.from(file.bytes).toString(), file.mimeType]).toEqual(["jpegbytes", "image/jpeg"]);
    await expect(wa.downloadMedia(s.tenantId, foreign)).rejects.toThrow("Not a media file of this Twilio account");
  });

  it("a download is capped in size", async () => {
    const acct = { accountSid: SID(), authToken: TOKEN() };
    const url = `https://api.twilio.com/2010-04-01/Accounts/${acct.accountSid}/Messages/MM${"a".repeat(32)}/Media/ME${"b".repeat(32)}`;
    const big = async () => ({ ok: true, status: 200, text: async () => "", arrayBuffer: async () => new ArrayBuffer(2048), headers: { get: () => null } });
    await expect(twilioDownloadMedia(big, acct, url, 1024)).rejects.toThrow("larger than");
    const declared = async () => ({ ok: true, status: 200, text: async () => "", arrayBuffer: async () => new ArrayBuffer(10), headers: { get: (n: string) => (n === "content-length" ? "99999999" : null) } });
    await expect(twilioDownloadMedia(declared, acct, url)).rejects.toThrow("larger than 16 MB");
    let auth = "";
    const ok = async (_u: string, init: { headers: Record<string, string> }) => {
      auth = init.headers.authorization!;
      return { ok: true, status: 200, text: async () => "", arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer, headers: { get: (n: string) => (n === "content-type" ? "audio/ogg; codecs=opus" : null) } };
    };
    expect(await twilioDownloadMedia(ok, acct, url)).toEqual({ bytes: new Uint8Array([1, 2, 3]), mimeType: "audio/ogg" });
    expect(auth).toBe(`Basic ${Buffer.from(`${acct.accountSid}:${acct.authToken}`).toString("base64")}`);
  });

  it("STOP unsubscribes the client from marketing everywhere and is answered on WhatsApp; START opts them in again", async () => {
    const s = await twSalon();
    const from = phone();
    const id = await client(s, { phone: from, optInWhatsapp: true, optInMarketing: true, optInSms: true, optInEmail: true, email: `stop${n}@example.test` });
    expect((await incoming(s, from, { Body: "STOP" })).statusCode).toBe(200);
    expect((await q("SELECT opt_in_marketing, opt_in_whatsapp, opt_in_sms, opt_in_email FROM clients WHERE id = $1", [id]))[0]).toEqual({ opt_in_marketing: false, opt_in_whatsapp: false, opt_in_sms: false, opt_in_email: false });
    expect(await q("SELECT channel::text, words FROM channel_opt_outs WHERE tenant_id = $1 AND address = $2", [s.tenantId, from])).toEqual([{ channel: "whatsapp", words: "STOP" }]);
    await settledWhere("SELECT status FROM notification_log WHERE tenant_id = $1 AND event = 'inbox_reply'", [s.tenantId]);
    expect((await waSent(s)).at(-1)!.body).toMatchObject({ To: `whatsapp:${from}`, Body: expect.stringMatching(/won't get offers from .+ any more/) });
    await incoming(s, from, { Body: "START" });
    expect((await q("SELECT opt_in_marketing, opt_in_whatsapp FROM clients WHERE id = $1", [id]))[0]).toEqual({ opt_in_marketing: true, opt_in_whatsapp: true });
  });

  it("AI replies, when the salon turned them on, answer through Twilio; a voice note is fetched from Twilio and heard", async () => {
    const s = await twSalon();
    expect((await call(h, "GET", "/whatsapp/ai", { token: s.token })).body).toMatchObject({ connected: true, enabled: false });
    expect((await call(h, "PUT", "/whatsapp/ai", { token: s.token, body: { enabled: true } })).body).toMatchObject({ connected: true, enabled: true });
    expect((await q("SELECT action, entity FROM audit_logs WHERE tenant_id = $1 AND action = 'whatsapp.ai_on'", [s.tenantId]))).toEqual([{ action: "whatsapp.ai_on", entity: "channel_account" }]);
    const from = phone();
    await call(h, "POST", "/dev/ai/script", { body: { tenantId: s.tenantId, answers: [{ text: "We're open 9 to 6 every day." }], transcripts: ["What time do you close?"] } });
    await incoming(s, from, { Body: "When are you open?" });
    const said = async (k: number) => {
      for (let i = 0; i < 100; i++) {
        const out = (await waSent(s)).filter((c) => c.body.To === `whatsapp:${from}`);
        if (out.length >= k) return out;
        await new Promise((r) => setTimeout(r, 50));
      }
      return (await waSent(s)).filter((c) => c.body.To === `whatsapp:${from}`);
    };
    expect((await said(1)).map((c) => c.body.Body)).toEqual(["We're open 9 to 6 every day."]);
    expect(await q("SELECT bot FROM messages WHERE tenant_id = $1 AND direction = 'outbound'", [s.tenantId])).toEqual([{ bot: true }]);

    // A voice note: downloaded with the salon's keys, written down, answered.
    const media = `https://api.twilio.com/2010-04-01/Accounts/${s.sid}/Messages/MM${randomBytes(16).toString("hex")}/Media/ME${randomBytes(16).toString("hex")}`;
    await h.redis.set(FAKE_TWILIO_MEDIA + media, JSON.stringify({ mimeType: "audio/ogg", base64: Buffer.from("OggS voice").toString("base64") }), "EX", 600);
    await call(h, "POST", "/dev/ai/script", { body: { tenantId: s.tenantId, answers: [{ text: "We close at 6pm." }] } });
    await incoming(s, from, { NumMedia: "1", MediaUrl0: media, MediaContentType0: "audio/ogg", Body: "" });
    expect((await said(2)).map((c) => c.body.Body)).toEqual(["We're open 9 to 6 every day.", "We close at 6pm."]);
    const voice = await q("SELECT attachments FROM messages WHERE tenant_id = $1 AND direction = 'inbound' AND type = 'audio'", [s.tenantId]);
    expect(voice[0].attachments[0]).toMatchObject({ kind: "voice", mediaId: media, transcript: "What time do you close?" });

    // Off: the next message waits for the team.
    await call(h, "PUT", "/whatsapp/ai", { token: s.token, body: { enabled: false } });
    await incoming(s, from, { Body: "And Sunday?" });
    await new Promise((r) => setTimeout(r, 300));
    expect(await said(3)).toHaveLength(2);
  });
});

describe("Meta-only features with Twilio", () => {
  it("are switched off: Meta's template screen, campaigns, Flows and the catalog say so; the Inbox and the team bot still work", async () => {
    const s = await twSalon();
    const tpl = await call(h, "GET", "/whatsapp/templates?locale=en", { token: s.token });
    expect(tpl.body).toMatchObject({ connected: false, provider: "twilio", data: [] });
    expect((await call(h, "GET", "/campaigns/audience?channel=whatsapp", { token: s.token })).body.connected).toBe(false);
    expect((await call(h, "GET", "/whatsapp/account", { token: s.token })).body.account).toBeNull();
    expect((await call(h, "POST", "/whatsapp/flows/booking", { token: s.token })).status).toBeGreaterThanOrEqual(400);
    expect((await call(h, "PUT", "/whatsapp/catalog", { token: s.token, body: { catalogId: "123456789" } })).status).toBeGreaterThanOrEqual(400);
    // The team bot is offered on the Twilio number.
    expect((await call(h, "GET", "/me/whatsapp-alerts", { token: s.token })).body).toMatchObject({ available: true, number: SENDER });
    // "Hi" isn't answered with Meta's menu (an interactive list): it lands in the Inbox for the team.
    const from = phone();
    await incoming(s, from, { Body: "Hi" });
    expect(await q("SELECT body FROM messages WHERE tenant_id = $1 AND direction = 'inbound'", [s.tenantId])).toEqual([{ body: "Hi" }]);
    expect((await waSent(s)).filter((c) => c.body.To === `whatsapp:${from}`)).toEqual([]);
  });
});

describe("tenant isolation", () => {
  it("each salon sees and uses only its own Twilio account and Content templates", async () => {
    const a = await twSalon();
    const b = await salonIn(h);
    const contentSid = HX();
    await call(h, "PUT", "/whatsapp/twilio/content", { token: a.token, body: { content: { booking_confirmed: { contentSid, variables: [] } } } });
    const vb = await call(h, "GET", "/whatsapp/twilio", { token: b.token });
    expect(vb.body).toMatchObject({ connected: false, account: null, content: {} });
    expect(JSON.stringify(vb.body)).not.toContain(contentSid);
    // B's content save has nothing to change, and A's is unchanged.
    expect((await call(h, "PUT", "/whatsapp/twilio/content", { token: b.token, body: { content: {} } })).status).toBe(400);
    expect((await call(h, "DELETE", "/whatsapp/twilio", { token: b.token })).status).toBe(404);
    expect((await call(h, "GET", "/whatsapp/twilio", { token: a.token })).body).toMatchObject({ connected: true, content: { booking_confirmed: { contentSid } } });
    // B's booking to an opted-in client doesn't go by A's WhatsApp.
    const id = await book(b, await client(b, { phone: phone(), optInWhatsapp: true }));
    expect((await settled(b, id)).map((l) => l.channel)).toEqual(["sms"]);
    // Row-level security: as the app's role under B, A's account row isn't there.
    expect(await withTenant(h.prisma, b.tenantId, (tx) => tx.channelAccount.findMany({ where: { channel: "whatsapp" }, select: { id: true } }))).toEqual([]);
    expect(await withTenant(h.prisma, a.tenantId, (tx) => tx.channelAccount.findMany({ where: { channel: "whatsapp", deletedAt: null }, select: { id: true } }))).toHaveLength(1);
  });
});

describe("the notify path", () => {
  it("a Meta template written before a move to Twilio isn't sent as a Content SID", async () => {
    const s = await twSalon();
    const notify = h.app.get(NotifyService);
    // Logged without being queued, so this test's own try is the only one.
    const id = await withTenant(h.prisma, s.tenantId, (tx) =>
      notify.add(tx, s.tenantId, { event: "booking_confirmed", channel: "whatsapp", recipient: phone(), dedupeKey: `t:${randomBytes(4).toString("hex")}`, body: "Hi", payload: { template: "booking_confirmed_v1", language: "en", params: [], buttons: [] } }),
    );
    const out = await notify.attempt(s.tenantId, id!, { once: true });
    expect(out).toMatchObject({ status: "failed", error: "Not sent: this message names a Meta template, and WhatsApp now goes through Twilio" });
  });
});

describe("secrets", () => {
  it("the auth token never reaches the log output, the message log or the audit log", async () => {
    const lines: string[] = [];
    const spies = (["log", "warn", "error", "debug", "verbose"] as const).map((m) => jest.spyOn(Logger.prototype, m).mockImplementation((...args: unknown[]) => void lines.push(JSON.stringify(args))));
    try {
      const s = await salonIn(h);
      const sid = SID();
      const authToken = TOKEN();
      // A refused connect (bad keys log a warning), a good one, a test message, a webhook with a bad signature.
      await call(h, "PUT", "/whatsapp/twilio", { token: s.token, body: { accountSid: sid, authToken: "0".repeat(32), from: SENDER } });
      expect((await call(h, "PUT", "/whatsapp/twilio", { token: s.token, body: { accountSid: sid, authToken, from: SENDER } })).status).toBe(200);
      await call(h, "POST", "/whatsapp/twilio/test", { token: s.token, body: { to: "+14165550100" } });
      await post(s.tenantId, { MessageSid: MSG(), From: "whatsapp:+14165550100", Body: "x" }, TOKEN());
      expect(lines.join("\n")).not.toContain(authToken);
      const stored = JSON.stringify([
        await q("SELECT body, error, payload FROM notification_log WHERE tenant_id = $1", [s.tenantId]),
        await q("SELECT diff FROM audit_logs WHERE tenant_id = $1", [s.tenantId]),
      ]);
      expect(stored).not.toContain(authToken);
    } finally {
      for (const sp of spies) sp.mockRestore();
    }
  });
});

// Phase 18F × 18E: WhatsApp through Twilio is the "whatsapp" channel for the owner's messaging rules.
describe("messaging rules with Twilio WhatsApp", () => {
  const rules = (s: Salon, patch: Partial<MessagingRules>) => call(h, "PUT", "/messaging/rules", { token: s.token, body: { ...MESSAGING_RULES_DEFAULTS, ...patch } });
  const days = (chat: ("whatsapp" | "sms")[]) => Array.from({ length: 7 }, () => ({ email: false, chat }));

  it("the main switch stops it, and the day schedule picks WhatsApp (Twilio) or a text", async () => {
    const s = await twSalon();
    await call(h, "PUT", "/whatsapp/twilio/content", { token: s.token, body: { content: { booking_confirmed: { contentSid: HX(), variables: ["first_name"] } } } });
    // Off: kept in the log, not sent, not even to Twilio.
    expect((await rules(s, { automatedOn: false })).status).toBe(200);
    const sentBefore = (await waSent(s)).length;
    const off = await book(s, await client(s, { phone: phone(), optInWhatsapp: true }));
    const l1 = await settled(s, off);
    expect(l1.map((l) => [l.channel, l.status])).toEqual([["whatsapp", "failed"]]);
    expect(l1[0]!.error).toMatch(/automated messages are turned off/);
    expect(await waSent(s)).toHaveLength(sentBefore);

    // On, and texts only every day: an opted-in client gets a text, not WhatsApp.
    expect((await rules(s, { daySchedule: { enabled: true, days: days(["sms"]) } })).status).toBe(200);
    const sms = await book(s, await client(s, { phone: phone(), optInWhatsapp: true }), at(TUESDAY, "12:00"));
    expect((await settled(s, sms)).map((l) => l.channel)).toEqual(["sms"]);
    // WhatsApp first: through Twilio.
    expect((await rules(s, { daySchedule: { enabled: true, days: days(["whatsapp", "sms"]) } })).status).toBe(200);
    const wa = await book(s, await client(s, { phone: phone(), optInWhatsapp: true }), at(TUESDAY, "14:00"));
    expect((await settled(s, wa)).map((l) => [l.channel, l.status])).toEqual([["whatsapp", "sent"]]);
    expect((await waSent(s)).length).toBe(sentBefore + 1);
  });
});

// Phase 18C × 18E: the salon's own Meta app is Meta too. One provider at a time, both ways, and Meta's webhooks (the
// platform's and the salon's own) never reach a salon whose WhatsApp goes through Twilio.
describe("own Meta app and Twilio", () => {
  type OwnApp = { appId: string; appSecret: string; accessToken: string; wabaId: string; phoneNumberId: string };
  const PLATFORM_SECRET = "fake-meta-app-secret-for-tests";
  const devApp = async () => (await call(h, "POST", "/dev/whatsapp/own-app", { origin: null, body: {} })).body as OwnApp;
  const ownApp = (s: Salon, a: OwnApp) => call(h, "POST", "/whatsapp/own-app", { token: s.token, body: { appId: a.appId, appSecret: a.appSecret, accessToken: a.accessToken, wabaId: a.wabaId, phoneNumberId: a.phoneNumberId } });
  const metaSign = (secret: string, payload: string) => `sha256=${createHmac("sha256", secret).update(payload).digest("hex")}`;
  const metaText = (phoneNumberId: string, wabaId: string, body: string) =>
    JSON.stringify({
      object: "whatsapp_business_account",
      entry: [{ id: wabaId, changes: [{ field: "messages", value: { messaging_product: "whatsapp", metadata: { display_phone_number: "15550783881", phone_number_id: phoneNumberId }, contacts: [{ profile: { name: "Asha" }, wa_id: "16505551234" }], messages: [{ from: "16505551234", id: `wamid.${randomBytes(8).toString("hex")}`, timestamp: String(Math.floor(Date.now() / 1000)), type: "text", text: { body } }] } }] }],
    });
  const inject = (url: string, payload: string, sig: string) => h.app.inject({ method: "POST", url, headers: { "content-type": "application/json", "x-hub-signature-256": sig }, payload });
  const metaCalls = async (account: string) => ((await call(h, "GET", `/dev/channels?provider=whatsapp&account=${account}`)).body as { data: unknown[] }).data.length;

  it("Twilio is refused while an own-app number is connected; own-app is refused while Twilio is; each after a disconnect", async () => {
    const s = await salonIn(h);
    const app = await devApp();
    const own = await ownApp(s, app);
    expect(own.status).toBe(200);
    expect(own.body.account.connectedVia).toBe("own_app");
    // waConnection reports the own app as Meta.
    expect((await call(h, "GET", "/whatsapp/twilio", { token: s.token })).body).toMatchObject({ connected: false, metaConnected: true });
    expect((await call(h, "GET", "/whatsapp/ai", { token: s.token })).body.connected).toBe(true);
    const tw = await call(h, "PUT", "/whatsapp/twilio", { token: s.token, body: { accountSid: SID(), authToken: TOKEN(), from: SENDER } });
    expect([tw.status, tw.body.error.code]).toEqual([409, "WA_PROVIDER_ACTIVE"]);
    expect(await q("SELECT id FROM channel_accounts WHERE tenant_id = $1 AND channel = 'whatsapp' AND deleted_at IS NULL", [s.tenantId])).toEqual([]);

    expect((await call(h, "DELETE", "/whatsapp/account", { token: s.token })).status).toBe(200);
    expect((await call(h, "PUT", "/whatsapp/twilio", { token: s.token, body: { accountSid: SID(), authToken: TOKEN(), from: SENDER } })).status).toBe(200);
    // Now the own app waits, and Meta is asked nothing for it.
    const app2 = await devApp();
    const before = [await metaCalls(app2.wabaId), await metaCalls(app2.phoneNumberId)];
    const again = await ownApp(s, app2);
    expect([again.status, again.body.error.code]).toEqual([409, "WA_PROVIDER_ACTIVE"]);
    expect([await metaCalls(app2.wabaId), await metaCalls(app2.phoneNumberId)]).toEqual(before);
    expect((await call(h, "GET", "/whatsapp/account", { token: s.token })).body.account).toBeNull();

    // Meta's hooks: the old own-app number's events and the salon's own-app hook don't reach this Twilio salon.
    const p = metaText(app.phoneNumberId, app.wabaId, "via the old Meta number");
    expect((await inject(`/api/v1/hooks/whatsapp/salon/${s.tenantId}`, p, metaSign(app.appSecret, p))).statusCode).toBe(401);
    expect((await inject("/api/v1/hooks/whatsapp", p, metaSign(PLATFORM_SECRET, p))).statusCode).toBe(200);
    expect(await q("SELECT id FROM messages WHERE tenant_id = $1 AND body = 'via the old Meta number'", [s.tenantId])).toEqual([]);

    expect((await call(h, "DELETE", "/whatsapp/twilio", { token: s.token })).status).toBe(200);
    expect((await ownApp(s, app2)).status).toBe(200);
    expect((await call(h, "GET", "/whatsapp/twilio", { token: s.token })).body).toMatchObject({ connected: false, metaConnected: true });
  });

  it("an Embedded Signup number let go for Twilio no longer routes the platform hook's messages to the salon", async () => {
    const s = await salonIn(h);
    const su = (await call(h, "POST", "/dev/whatsapp/signup", { origin: null, body: {} })).body as { code: string; wabaId: string; phoneNumberId: string };
    expect((await call(h, "POST", "/whatsapp/embedded-signup", { token: s.token, body: su })).status).toBe(200);
    expect((await call(h, "DELETE", "/whatsapp/account", { token: s.token })).status).toBe(200);
    expect((await call(h, "PUT", "/whatsapp/twilio", { token: s.token, body: { accountSid: SID(), authToken: TOKEN(), from: SENDER } })).status).toBe(200);
    const p = metaText(su.phoneNumberId, su.wabaId, "old embedded number");
    expect((await inject("/api/v1/hooks/whatsapp", p, metaSign(PLATFORM_SECRET, p))).statusCode).toBe(200);
    expect(await q("SELECT id FROM messages WHERE tenant_id = $1", [s.tenantId])).toEqual([]);
  });
});
