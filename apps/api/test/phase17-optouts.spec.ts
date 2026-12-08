// Phase 17 follow-up (Developer C, review items 3–6 and 13, QA item B): opt-out words and WhatsApp marketing consent.
// - On WhatsApp, Telegram and Viber only STOP, STOPALL, UNSUBSCRIBE, ARRET/ARRÊT, ARRETER, DESABONNER/DÉSABONNER opt
//   out (START, UNSTOP, RECOMMENCER opt back in); CANCEL, END and QUIT are opt-outs on SMS only ("Cancel" on WhatsApp is
//   an ordinary message: the AI or the team gets it).
// - A STOP from an address that isn't a client is answered, kept for the salon/channel/address, and applied when a
//   client gets that address (created or edited) or the chat is linked to a client; START removes it.
// - The AI never answers a keyword, including one that arrives while an answer is being prepared.
// - WhatsApp marketing needs the WhatsApp opt-in (service messages) and marketing consent (express, or implied and not
//   withdrawn); the WhatsApp opt-in alone is not marketing consent.
// - Meta's user_preferences webhook ("Stop promotions" in WhatsApp): stop = an unsubscribe from marketing; resume = noted.
// CHANNELS_MODE=fake plays Meta and Telegram, AI_MODE=fake plays OpenAI.
import { createHmac, randomInt } from "node:crypto";
import { type Salon, salonIn } from "./booking-fixtures";
import { call, type Harness, openHarness } from "./support";
import { WaAiService } from "../src/modules/ai/wa-ai.service";
import { NotifyService } from "../src/modules/messaging/notify.service";

let h: Harness;
let notify: NotifyService;
beforeAll(async () => {
  h = await openHarness();
  notify = h.app.get(NotifyService);
});
afterAll(() => h.close());

const APP_SECRET = "fake-meta-app-secret-for-tests";
const q = async (sql: string, params: unknown[] = []) => (await h.owner.query(sql, params)).rows;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const toronto = () => `+14162${String(randomInt(100_000, 999_999))}`;

type WaSalon = Salon & { wabaId: string; phoneNumberId: string };
type Sent = { method: string; body: any }; // eslint-disable-line @typescript-eslint/no-explicit-any -- Meta request bodies are checked field by field

async function waSalon(o: { locale?: string; ai?: boolean } = {}): Promise<WaSalon> {
  const s = await salonIn(h, { timezone: "America/Toronto" });
  await q("UPDATE tenants SET country = 'CA', currency = 'CAD', locale = $2 WHERE id = $1", [s.tenantId, o.locale ?? "en"]);
  const su = (await call(h, "POST", "/dev/whatsapp/signup", { origin: null, body: {} })).body as { code: string; wabaId: string; phoneNumberId: string };
  expect((await call(h, "POST", "/whatsapp/embedded-signup", { token: s.token, body: su })).status).toBe(200);
  if (o.ai) expect((await call(h, "PUT", "/whatsapp/ai", { token: s.token, body: { enabled: true } })).body).toMatchObject({ enabled: true });
  return { ...s, wabaId: su.wabaId, phoneNumberId: su.phoneNumberId };
}
const hook = (payload: string) =>
  h.app.inject({ method: "POST", url: "/api/v1/hooks/whatsapp", headers: { "content-type": "application/json", "x-hub-signature-256": `sha256=${createHmac("sha256", APP_SECRET).update(payload).digest("hex")}` }, payload });
async function write(s: WaSalon, e164: string, message: Record<string, unknown>) {
  const digits = e164.slice(1);
  const value = { messaging_product: "whatsapp", metadata: { display_phone_number: "14165550000", phone_number_id: s.phoneNumberId }, contacts: [{ profile: { name: "Chloé" }, wa_id: digits }], messages: [{ from: digits, id: `wamid.d1.${Math.random()}`, timestamp: String(Math.floor(Date.now() / 1000)), ...message }] };
  expect((await hook(JSON.stringify({ object: "whatsapp_business_account", entry: [{ id: s.wabaId, changes: [{ field: "messages", value }] }] }))).statusCode).toBe(200);
}
/** Meta's user_preferences change: the person chose "Stop promotions" (stop) or turned them back on (resume). */
async function preference(s: WaSalon, e164: string, value: "stop" | "resume") {
  const v = { messaging_product: "whatsapp", metadata: { display_phone_number: "14165550000", phone_number_id: s.phoneNumberId }, contacts: [{ wa_id: e164.slice(1) }], user_preferences: [{ wa_id: e164.slice(1), detail: "User requested to stop marketing messages", category: "marketing_messages", value, timestamp: Math.floor(Date.now() / 1000) }] };
  expect((await hook(JSON.stringify({ object: "whatsapp_business_account", entry: [{ id: s.wabaId, changes: [{ field: "user_preferences", value: v }] }] }))).statusCode).toBe(200);
}
const text = (body: string) => ({ type: "text", text: { body } });
const sentTo = async (s: WaSalon, e164: string) =>
  ((await call(h, "GET", `/dev/channels?provider=whatsapp&account=${s.phoneNumberId}`)).body as { data: Sent[] }).data.filter((c) => c.method === "messages" && c.body.to === e164.slice(1)).reverse();
async function answers(s: WaSalon, e164: string, count: number) {
  for (let i = 0; i < 100; i++) {
    for (const r of await q("SELECT id FROM notification_log WHERE tenant_id = $1 AND channel = 'whatsapp' AND status = 'queued'", [s.tenantId])) await notify.attempt(s.tenantId, r.id);
    const m = await sentTo(s, e164);
    if (m.length >= count) return m;
    await sleep(50);
  }
  throw new Error(`expected ${count} WhatsApp messages to ${e164}, got ${(await sentTo(s, e164)).length}`);
}
async function settled(s: WaSalon, e164: string) {
  await sleep(400);
  for (const r of await q("SELECT id FROM notification_log WHERE tenant_id = $1 AND channel = 'whatsapp' AND status = 'queued'", [s.tenantId])) await notify.attempt(s.tenantId, r.id);
  return sentTo(s, e164);
}
const bodyOf = (m: Sent) => (m.body.text?.body ?? m.body.interactive?.body?.text ?? "") as string;
async function client(s: Salon, body: Record<string, unknown>) {
  const r = await call(h, "POST", "/clients", { token: s.token, body: { firstName: "Chloé", lastName: "Tremblay", ...body } });
  if (r.status !== 201) throw new Error(`client: ${r.status} ${JSON.stringify(r.body)}`);
  return r.body.id as string;
}
const consent = async (id: string) =>
  (await q("SELECT opt_in_marketing, opt_in_whatsapp, opt_in_sms, opt_in_email, marketing_unsubscribed_at FROM clients WHERE id = $1", [id]))[0] as Record<string, unknown>;
const OUT = { opt_in_marketing: false, opt_in_whatsapp: false, opt_in_sms: false, opt_in_email: false, marketing_unsubscribed_at: expect.any(Date) };
const ALL_IN = { optInMarketing: true, optInWhatsapp: true, optInSms: true, optInEmail: true };
const kept = (s: Salon, channel: string, address: string) => q("SELECT words FROM channel_opt_outs WHERE tenant_id = $1 AND channel = $2 AND address = $3", [s.tenantId, channel, address]);
const script = async (s: Salon, a: unknown[]) => expect((await call(h, "POST", "/dev/ai/script", { body: { tenantId: s.tenantId, answers: a } })).status).toBe(200);
const aiCalls = async (s: Salon) => ((await call(h, "GET", `/dev/ai/calls?tenantId=${s.tenantId}`)).body.data as Array<{ transcription?: unknown }>).filter((c) => !c.transcription);
const botSaid = async (s: Salon) => (await q("SELECT m.body FROM messages m JOIN conversations c ON c.id = m.conversation_id WHERE c.tenant_id = $1 AND m.direction = 'outbound' AND m.bot", [s.tenantId])).map((r) => r.body);
const convOf = async (s: Salon, e164: string) => ((await call(h, "GET", "/inbox?channel=whatsapp&status=all", { token: s.token })).body.data as Array<{ id: string; address: string; client: { id: string } | null }>).find((c) => c.address === e164)!;
const audience = async (s: Salon, ch = "whatsapp") => (await call(h, "GET", `/campaigns/audience?channel=${ch}`, { token: s.token })).body.consenting as number;

describe("WhatsApp keywords (review items 3, 13)", () => {
  it('"Cancel", "END", "quit" on WhatsApp are messages, not opt-outs: the client stays in and the AI answers', async () => {
    const s = await waSalon({ ai: true });
    await script(s, [{ text: "Sure, which booking?" }, { text: "Ok." }, { text: "Ok!" }]);
    const p = toronto();
    const id = await client(s, { phone: p, ...ALL_IN });
    for (const w of ["Cancel", "END", "quit"]) {
      await write(s, p, text(w));
      await sleep(300);
    }
    await settled(s, p);
    expect(await consent(id)).toMatchObject({ opt_in_marketing: true, opt_in_whatsapp: true, marketing_unsubscribed_at: null });
    expect((await aiCalls(s)).length).toBeGreaterThanOrEqual(1);
    expect(await kept(s, "whatsapp", p)).toEqual([]);
  });

  it("DÉSABONNER, desabonner, ARRETER and Arrêter opt a client out, answered in French; STOPALL too, in English", async () => {
    const s = await waSalon();
    const cases: Array<[string, RegExp]> = [
      ["DÉSABONNER", /^Vous ne recevrez plus d'offres de /],
      ["desabonner", /^Vous ne recevrez plus d'offres de /],
      ["ARRETER", /^Vous ne recevrez plus d'offres de /],
      ["Arrêter.", /^Vous ne recevrez plus d'offres de /],
      ["STOPALL", /^You won't get offers from /],
      ["ＳＴＯＰ", /^You won't get offers from /], // full-width letters, NFKC-normalised
    ];
    for (const [word, answer] of cases) {
      const p = toronto();
      const id = await client(s, { phone: p, ...ALL_IN });
      await write(s, p, text(word));
      expect([word, await consent(id)]).toEqual([word, OUT]);
      expect([word, bodyOf((await answers(s, p, 1))[0]!)]).toEqual([word, expect.stringMatching(answer)]);
    }
  });

  it("RECOMMENCER opts a client back in (WhatsApp + marketing), answered in French", async () => {
    const s = await waSalon();
    const p = toronto();
    const id = await client(s, { phone: p, ...ALL_IN });
    await write(s, p, text("ARRÊT"));
    await answers(s, p, 1);
    await write(s, p, text("Recommencer"));
    expect(bodyOf((await answers(s, p, 2))[1]!)).toMatch(/^Vous recevrez à nouveau les offres de /);
    expect(await consent(id)).toMatchObject({ opt_in_marketing: true, opt_in_whatsapp: true });
  });
});

describe("a STOP from an address that isn't a client (review items 4, 5)", () => {
  it("is answered, never by the AI (on), and kept for the address", async () => {
    const s = await waSalon({ ai: true });
    await script(s, [{ text: "AI SHOULD NOT SAY THIS" }]);
    const p = toronto();
    await write(s, p, text("STOP"));
    const sent = await answers(s, p, 1);
    expect(bodyOf(sent[0]!)).toMatch(/^You won't get offers from /);
    expect(await settled(s, p)).toHaveLength(1);
    expect(await aiCalls(s)).toEqual([]);
    expect(await botSaid(s)).toEqual([]);
    expect(await kept(s, "whatsapp", p)).toEqual([{ words: "STOP" }]);
    expect(await convOf(s, p)).toMatchObject({ client: null });
  });

  it("applied when a client is created with that number, or a client's number is changed to it (recorded as a keyword)", async () => {
    const s = await waSalon();
    const [a, b] = [toronto(), toronto()];
    await write(s, a, text("UNSUBSCRIBE"));
    await write(s, b, text("Arrêt"));
    const created = await client(s, { phone: a, ...ALL_IN });
    expect(await consent(created)).toEqual(OUT);
    // Never in: no consent is recorded for them at all (the ticks the desk sent didn't take).
    expect(await q("SELECT channel FROM marketing_consents WHERE client_id = $1 AND granted", [created])).toEqual([]);

    const edited = await client(s, { firstName: "Liam", phone: toronto(), ...ALL_IN });
    expect(await consent(edited)).toMatchObject({ opt_in_marketing: true, marketing_unsubscribed_at: null });
    expect((await call(h, "PATCH", `/clients/${edited}`, { token: s.token, body: { phone: b } })).status).toBe(200);
    expect(await consent(edited)).toEqual(OUT);
    // Their consents withdrawn, recorded as the address's keyword.
    expect((await q("SELECT channel, source FROM marketing_consents WHERE client_id = $1 AND NOT granted ORDER BY channel", [edited])).map((r) => `${r.channel}:${r.source}`)).toEqual([
      "email:keyword",
      "marketing:keyword",
      "sms:keyword",
      "whatsapp:keyword",
    ]);
    // Someone else's number: untouched.
    const other = await client(s, { firstName: "Noor", phone: toronto(), ...ALL_IN });
    expect(await consent(other)).toMatchObject({ opt_in_marketing: true, opt_in_whatsapp: true });
  });

  it("applied when the chat is linked to a client", async () => {
    const s = await waSalon();
    const p = toronto();
    await write(s, p, text("stop"));
    await answers(s, p, 1);
    const id = await client(s, { phone: toronto(), ...ALL_IN });
    const conv = await convOf(s, p);
    expect((await call(h, "PATCH", `/inbox/${conv.id}`, { token: s.token, body: { clientId: id } })).status).toBe(200);
    expect(await consent(id)).toEqual(OUT);
    expect((await q("SELECT count(*)::int AS n FROM audit_logs WHERE entity_id = $1 AND action = 'client.unsubscribe'", [id]))[0].n).toBe(1);
  });

  it("START (or RECOMMENCER) removes it: a client made afterwards keeps their consent", async () => {
    const s = await waSalon();
    const [a, b] = [toronto(), toronto()];
    await write(s, a, text("STOP"));
    await write(s, a, text("START"));
    await write(s, b, text("DÉSABONNER"));
    await write(s, b, text("RECOMMENCER"));
    expect(bodyOf((await answers(s, b, 2))[1]!)).toMatch(/^Vous recevrez à nouveau les offres de /);
    expect([await kept(s, "whatsapp", a), await kept(s, "whatsapp", b)]).toEqual([[], []]);
    for (const p of [a, b]) expect(await consent(await client(s, { phone: p, ...ALL_IN }))).toMatchObject({ opt_in_marketing: true, opt_in_whatsapp: true, marketing_unsubscribed_at: null });
  });

  it("another salon's record changes nothing here", async () => {
    const [s, t] = [await waSalon(), await waSalon()];
    const p = toronto();
    await write(s, p, text("STOP"));
    expect(await consent(await client(t, { phone: p, ...ALL_IN }))).toMatchObject({ opt_in_marketing: true, marketing_unsubscribed_at: null });
  });
});

describe("Telegram and SMS keywords", () => {
  async function telegram(s: Salon) {
    const bot = String(randomInt(10_000_000, 99_999_999));
    expect((await call(h, "PUT", "/channels/telegram", { token: s.token, body: { channel: "telegram", botToken: `${bot}:AAH4kq2Zx_9fJ-3vYpQrL8sTn0wEbCdUi` } })).status).toBe(200);
    const calls = (await call(h, "GET", `/dev/channels?provider=telegram&account=${bot}`)).body.data as Array<{ method: string; body: Record<string, string> }>;
    const secret = calls.find((c) => c.method === "setWebhook")!.body.secret_token!;
    let update = 0;
    return (chatId: string, t: string) =>
      call(h, "POST", `/hooks/telegram/${s.tenantId}`, {
        origin: null,
        headers: { "x-telegram-bot-api-secret-token": secret },
        body: { update_id: ++update, message: { message_id: update, text: t, chat: { id: Number(chatId), type: "private" }, from: { id: Number(chatId), first_name: "Asha" } } },
      });
  }

  it("Telegram: CANCEL is a message; DÉSABONNER opts out; a stranger's STOP is applied when a client is given that chat", async () => {
    const s = await salonIn(h);
    const say = await telegram(s);
    const [known, stranger] = [String(randomInt(100_000_000, 999_999_999)), String(randomInt(100_000_000, 999_999_999))];
    const id = await client(s, { optInMarketing: true });
    await q("UPDATE clients SET telegram_chat_id = $2 WHERE id = $1", [id, known]);
    expect((await say(known, "CANCEL")).status).toBe(200);
    expect(await consent(id)).toMatchObject({ opt_in_marketing: true, marketing_unsubscribed_at: null });
    await say(known, "DÉSABONNER");
    expect(await consent(id)).toMatchObject({ opt_in_marketing: false, marketing_unsubscribed_at: expect.any(Date) });

    await say(stranger, "STOP");
    expect(await kept(s, "telegram", stranger)).toEqual([{ words: "STOP" }]);
    const later = await client(s, { firstName: "Asha", optInMarketing: true });
    await q("UPDATE clients SET telegram_chat_id = $2 WHERE id = $1", [later, stranger]);
    expect(await consent(later)).toMatchObject({ opt_in_marketing: false, marketing_unsubscribed_at: expect.any(Date) });
  });

  it("SMS: CANCEL still opts out (Twilio's list)", async () => {
    const s = await salonIn(h);
    const AUTH = "0123456789abcdef0123456789abcdef";
    const sid = `AC${createHmac("md5", String(Math.random())).digest("hex")}`;
    expect((await call(h, "PUT", "/channels/sms", { token: s.token, body: { channel: "sms", provider: "twilio", accountSid: sid, authToken: AUTH, from: "+16475550123" } })).status).toBe(200);
    const mobile = toronto();
    const id = await client(s, { phone: mobile, optInSms: true, optInMarketing: true });
    const params = { From: mobile, Body: "Cancel", MessageSid: "SMd1" };
    const { twilioSignature } = await import("@salon/channels");
    const r = await h.app.inject({
      method: "POST",
      url: `/api/v1/hooks/sms/${s.tenantId}`,
      headers: { "content-type": "application/x-www-form-urlencoded", "x-twilio-signature": twilioSignature(AUTH, `http://api.test/api/v1/hooks/sms/${s.tenantId}`, params) },
      payload: new URLSearchParams(params).toString(),
    });
    expect(r.statusCode).toBe(200);
    expect(await consent(id)).toMatchObject({ opt_in_sms: false, opt_in_marketing: false, marketing_unsubscribed_at: expect.any(Date) });
  });
});

describe("the AI and a keyword that arrives while an answer is prepared (review item 6)", () => {
  it("answer() stops when the last thing the client said is a keyword", async () => {
    const s = await waSalon({ ai: true });
    await script(s, [{ text: "AI SHOULD NOT SAY THIS" }]);
    const p = toronto();
    await client(s, { phone: p, ...ALL_IN });
    await write(s, p, text("STOP"));
    await answers(s, p, 1);
    // The Inbox's answer is not a bot message, so the last turn the AI would see is… the STOP, or the answer: make it the STOP.
    const conv = await convOf(s, p);
    await q("DELETE FROM messages WHERE conversation_id = $1 AND direction = 'outbound'", [conv.id]);
    const ai = h.app.get(WaAiService) as unknown as { answer(t: string, c: string, m: unknown): Promise<void> };
    await ai.answer(s.tenantId, conv.id, { id: "wamid.x", type: "text", text: "hello" });
    expect(await aiCalls(s)).toEqual([]);
    expect(await botSaid(s)).toEqual([]);
  });
});

describe("WhatsApp marketing consent (QA item B)", () => {
  it("the WhatsApp opt-in alone isn't marketing consent; with express marketing or a recent visit it is; marketing without the WhatsApp opt-in isn't", async () => {
    const s = await waSalon();
    const onlyWa = await client(s, { phone: toronto(), optInWhatsapp: true });
    expect(await audience(s)).toBe(0);
    await client(s, { firstName: "Mo", phone: toronto(), optInWhatsapp: true, optInMarketing: true });
    expect(await audience(s)).toBe(1);
    await q("UPDATE clients SET last_visit_at = now() - interval '30 days' WHERE id = $1", [onlyWa]);
    expect(await audience(s)).toBe(2);
    await client(s, { firstName: "Zed", phone: toronto(), optInMarketing: true });
    expect(await audience(s)).toBe(2);
  });

  it("after a STOP, a recent visit doesn't bring WhatsApp marketing back, nor does the WhatsApp opt-in; START does", async () => {
    const s = await waSalon();
    const p = toronto();
    const id = await client(s, { phone: p, ...ALL_IN });
    await q("UPDATE clients SET last_visit_at = now() - interval '3 days' WHERE id = $1", [id]);
    await write(s, p, text("STOP"));
    await answers(s, p, 1);
    expect((await call(h, "PATCH", `/clients/${id}`, { token: s.token, body: { optInWhatsapp: true } })).status).toBe(200);
    expect(await audience(s)).toBe(0);
    await write(s, p, text("START"));
    await answers(s, p, 2);
    expect(await audience(s)).toBe(1);
  });
});

describe("Meta's user_preferences webhook (the marketing template's 'Stop promotions')", () => {
  it("stop: marketing off on every channel, the WhatsApp opt-in (service messages) kept, audited; nothing sent back", async () => {
    const s = await waSalon();
    const p = toronto();
    const id = await client(s, { phone: p, ...ALL_IN });
    await preference(s, p, "stop");
    expect(await consent(id)).toEqual({ ...OUT, opt_in_whatsapp: true });
    expect(await audience(s)).toBe(0);
    expect((await q("SELECT diff FROM audit_logs WHERE entity_id = $1 AND action = 'client.unsubscribe'", [id]))[0].diff).toMatchObject({ source: "whatsapp_user_preferences" });
    expect(await settled(s, p)).toEqual([]);
  });

  it("resume: noted, consent unchanged (marketing comes back with an express opt-in)", async () => {
    const s = await waSalon();
    const p = toronto();
    const id = await client(s, { phone: p, ...ALL_IN });
    await preference(s, p, "stop");
    await preference(s, p, "resume");
    expect(await consent(id)).toEqual({ ...OUT, opt_in_whatsapp: true });
    expect((await q("SELECT count(*)::int AS n FROM audit_logs WHERE entity_id = $1 AND action = 'client.marketing_resume_requested'", [id]))[0].n).toBe(1);
  });

  it("a number that isn't a client: nothing kept, nothing changed", async () => {
    const s = await waSalon();
    const p = toronto();
    await preference(s, p, "stop");
    expect(await kept(s, "whatsapp", p)).toEqual([]);
    expect(await consent(await client(s, { phone: p, ...ALL_IN }))).toMatchObject({ opt_in_marketing: true });
  });
});
