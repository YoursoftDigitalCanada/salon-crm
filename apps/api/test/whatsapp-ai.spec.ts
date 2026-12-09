// Phase 11 AI replies on WhatsApp (PLAN.md §2I "Book via WhatsApp, AI conversational", "Human handoff"; review log
// #62, voice notes #63). With the salon's AI replies on, a client's words are answered by the model with the salon's tools: it finds
// the service, checks free times and books, all in the chat, and every turn is in the Inbox (the bot's marked). The
// bot steps back when the chat is handed to a person or the team replies, and comes back when they resume it or after
// 24 quiet hours. AI_MODE=fake plays OpenAI: each test scripts the model's answers for its salon (POST /dev/ai/script)
// and reads what the model was sent (GET /dev/ai/calls), so the tools' real answers can be checked. CHANNELS_MODE=fake
// plays Meta.
import { createHmac } from "node:crypto";
import { at, nextWeekday, type Salon, salonIn } from "./booking-fixtures";
import { call, type Harness, openHarness } from "./support";

let h: Harness;
beforeAll(async () => {
  h = await openHarness();
});
afterAll(() => h.close());

const APP_SECRET = "fake-meta-app-secret-for-tests";
const DAY = nextWeekday(2);
const q = async (sql: string, params: unknown[] = []) => (await h.owner.query(sql, params)).rows;
let n = 0;
const phone = () => `+9197${String(Date.now() % 1_000_000).padStart(6, "0")}${String(++n % 100).padStart(2, "0")}`;
type WaSalon = Salon & { wabaId: string; phoneNumberId: string };
type Msg = { id: string; direction: string; body: string | null; bot: boolean; by: string | null; attachments: Array<Record<string, unknown>> };
type Req = { instructions: string; input: Array<Record<string, any>>; tools?: Array<{ name: string }> }; // eslint-disable-line @typescript-eslint/no-explicit-any -- OpenAI request items

async function waSalon(ai = true): Promise<WaSalon> {
  const s = await salonIn(h);
  const su = (await call(h, "POST", "/dev/whatsapp/signup", { origin: null, body: {} })).body as { code: string; wabaId: string; phoneNumberId: string };
  expect((await call(h, "POST", "/whatsapp/embedded-signup", { token: s.token, body: su })).status).toBe(200);
  if (ai) expect((await call(h, "PUT", "/whatsapp/ai", { token: s.token, body: { enabled: true } })).body).toEqual({ available: true, connected: true, enabled: true });
  return { ...s, wabaId: su.wabaId, phoneNumberId: su.phoneNumberId };
}
const hook = (payload: string) =>
  h.app.inject({ method: "POST", url: "/api/v1/hooks/whatsapp", headers: { "content-type": "application/json", "x-hub-signature-256": `sha256=${createHmac("sha256", APP_SECRET).update(payload).digest("hex")}` }, payload });
async function write(s: WaSalon, who: { phone?: string; userId?: string; name?: string }, message: Record<string, unknown>) {
  const contact = { profile: { name: who.name ?? "Ravi" }, ...(who.phone ? { wa_id: who.phone.slice(1) } : {}), ...(who.userId ? { user_id: who.userId } : {}) };
  const value = { messaging_product: "whatsapp", metadata: { display_phone_number: "15550000000", phone_number_id: s.phoneNumberId }, contacts: [contact], messages: [{ ...(who.phone ? { from: who.phone.slice(1) } : {}), ...(who.userId ? { from_user_id: who.userId } : {}), id: `wamid.ai.${Math.random()}`, timestamp: String(Math.floor(Date.now() / 1000)), ...message }] };
  expect((await hook(JSON.stringify({ object: "whatsapp_business_account", entry: [{ id: s.wabaId, changes: [{ field: "messages", value }] }] }))).statusCode).toBe(200);
}
const text = (body: string) => ({ type: "text", text: { body } });
const script = async (s: Salon, answers: unknown[], transcripts: string[] = []) => expect((await call(h, "POST", "/dev/ai/script", { body: { tenantId: s.tenantId, answers, transcripts } })).status).toBe(200);
/** A voice note the client "records": the stand-in keeps the file under a media id, as Meta would. */
async function voiceNote(s: WaSalon, mimeType = "audio/ogg; codecs=opus") {
  const bytes = Buffer.from("OggS fake opus voice note bytes");
  const id = (await call(h, "POST", "/dev/whatsapp/media", { body: { phoneNumberId: s.phoneNumberId, mimeType, base64: bytes.toString("base64") } })).body.id as string;
  return { message: { type: "audio", audio: { mime_type: mimeType, id, voice: true } }, size: bytes.length };
}
const calls = async (s: Salon) => ((await call(h, "GET", `/dev/ai/calls?tenantId=${s.tenantId}`)).body.data as Array<Req & { transcription?: Record<string, unknown> }>).reverse();
/** What the text model was asked (transcriptions left out). */
const asked = async (s: Salon) => (await calls(s)).filter((c) => !c.transcription);
const heard = async (s: Salon) => (await calls(s)).filter((c) => c.transcription).map((c) => c.transcription!);
const conv = async (s: Salon) => (await call(h, "GET", "/inbox?channel=whatsapp&status=all", { token: s.token })).body.data[0] as { id: string; botPausedUntil: string | null; unread: number };
const msgs = async (s: Salon, id: string) => (await call(h, "GET", `/inbox/${id}/messages`, { token: s.token })).body.data as Msg[];
/** Waits until the bot has written `count` answers in the chat. */
async function botSaid(s: Salon, count: number) {
  for (let i = 0; i < 200; i++) {
    const c = await conv(s);
    const mine = c ? (await msgs(s, c.id)).filter((m) => m.bot) : [];
    if (mine.length >= count) return mine;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`the bot hasn't said ${count} things`);
}
/** Gives the bot a moment, for checking that it stayed quiet. */
const settle = () => new Promise((r) => setTimeout(r, 400));
const outputs = (r: Req) => r.input.filter((i) => i.type === "function_call_output").map((i) => JSON.parse(i.output as string) as { success: boolean; message: string; data: any }); // eslint-disable-line @typescript-eslint/no-explicit-any -- tool data

describe("AI replies on WhatsApp", () => {
  it("off until the salon turns it on, and only with WhatsApp connected", async () => {
    const bare = await salonIn(h);
    expect((await call(h, "GET", "/whatsapp/ai", { token: bare.token })).body).toEqual({ available: true, connected: false, enabled: false });
    expect((await call(h, "PUT", "/whatsapp/ai", { token: bare.token, body: { enabled: true } })).body.error.code).toBe("WHATSAPP_NOT_CONNECTED");
    const s = await waSalon(false);
    expect((await call(h, "GET", "/whatsapp/ai", { token: s.token })).body.enabled).toBe(false);
    await write(s, { phone: phone() }, text("Do you have time for a cut tomorrow?"));
    await settle();
    expect(await asked(s)).toEqual([]);
    expect((await conv(s)).unread).toBe(1);
  });

  it("books a cut from free text over a few messages, with live times; every turn is in the Inbox", async () => {
    const s = await waSalon();
    const mobile = phone();
    const [asha] = s.staff;
    // The model looks up the services and Asha's free times, then asks which one.
    await script(s, [
      { calls: [{ name: "list_services", arguments: {} }] },
      { calls: [{ name: "check_availability", arguments: { service_ids: [s.svc.cut], staff_id: asha, date: DAY } }] },
      { text: "Asha is free at 10:00, 10:30 and 11:00. Which one suits you?" },
    ]);
    await write(s, { phone: mobile, name: "Ravi" }, text("kal haircut with Asha milega?"));
    const [first] = await botSaid(s, 1);
    expect(first!.body).toBe("Asha is free at 10:00, 10:30 and 11:00. Which one suits you?");
    let reqs = await asked(s);
    expect(reqs).toHaveLength(3);
    expect(reqs[0]!.instructions).toMatch(/WhatsApp assistant of .*Today is \w+ \d{4}-\d{2}-\d{2}, \d{2}:\d{2} in the salon's time zone \(Asia\/Kolkata\)/s);
    expect(reqs[0]!.instructions).toContain("ask their name");
    expect(reqs[0]!.tools!.map((t) => t.name)).toEqual(["list_services", "check_availability", "book_appointment", "my_appointments", "cancel_appointment", "salon_info", "talk_to_human", "search_knowledge"]);
    expect(reqs[0]!.input).toEqual([{ role: "user", content: "kal haircut with Asha milega?" }]);
    const services = outputs(reqs[1]!)[0]!;
    expect(services.data.services).toEqual(expect.arrayContaining([expect.objectContaining({ id: s.svc.cut, name: "Cut", minutes: 30, price: expect.stringContaining("500"), staff: expect.arrayContaining([{ id: asha, name: "Asha" }]) })]));
    const times = outputs(reqs[2]!).at(-1)!;
    expect(times.success).toBe(true);
    const eleven = (times.data.times as { starts_at: string; time: string }[]).find((t) => t.starts_at === at(DAY, "11:00"));
    expect(eleven).toBeDefined();

    // The client picks 11:00 and gives their name: booked.
    await script(s, [{ calls: [{ name: "book_appointment", arguments: { service_ids: [s.svc.cut], staff_id: asha, starts_at: eleven!.starts_at, name: "Ravi Kumar" } }] }, { text: "Booked! See you at 11:00." }]);
    await write(s, { phone: mobile }, text("11 baje theek hai, naam Ravi Kumar"));
    await botSaid(s, 2);
    reqs = await asked(s);
    // The model saw the whole chat so far, the bot's own answer included.
    expect(reqs[3]!.input.slice(0, 3)).toEqual([
      { role: "user", content: "kal haircut with Asha milega?" },
      { role: "assistant", content: "Asha is free at 10:00, 10:30 and 11:00. Which one suits you?" },
      { role: "user", content: "11 baje theek hai, naam Ravi Kumar" },
    ]);
    const booked = outputs(reqs[4]!)[0]!;
    expect(booked).toMatchObject({ success: true, data: { ref: expect.any(String), staff: "Asha", services: "Cut", manage_link: expect.stringContaining("/manage/") } });
    const [appt] = await q("SELECT a.source, a.status, a.starts_at, c.first_name, c.last_name, c.phone_e164 FROM appointments a JOIN clients c ON c.id = a.client_id WHERE a.tenant_id = $1 AND a.ref_code = $2", [s.tenantId, booked.data.ref]);
    expect(appt).toMatchObject({ source: "whatsapp", first_name: "Ravi", last_name: "Kumar", phone_e164: mobile });
    expect(new Date(appt.starts_at).toISOString()).toBe(eleven!.starts_at);
    expect((await q("SELECT tool, status FROM tool_executions WHERE tenant_id = $1 ORDER BY created_at", [s.tenantId])).map((r) => `${r.tool}:${r.status}`)).toEqual(["list_services:completed", "check_availability:completed", "book_appointment:completed"]);
    // In the Inbox: both of the client's messages and both answers, the bot's marked; the answers went to WhatsApp.
    const c = await conv(s);
    expect((await msgs(s, c.id)).map((m) => [m.direction, m.bot])).toEqual([["inbound", false], ["outbound", true], ["inbound", false], ["outbound", true]]);
    for (let i = 0; i < 100; i++) {
      const out = ((await call(h, "GET", `/dev/channels?provider=whatsapp&account=${s.phoneNumberId}`)).body.data as { body: { text?: { body: string } } }[]).map((x) => x.body.text?.body);
      if (out.includes("Booked! See you at 11:00.")) break;
      if (i === 99) throw new Error("not sent on WhatsApp");
      await new Promise((r) => setTimeout(r, 50));
    }
  });

  it("hands an upset client to the team: the bot goes quiet until resumed", async () => {
    const s = await waSalon();
    const mobile = phone();
    await script(s, [{ calls: [{ name: "talk_to_human", arguments: { reason: "unhappy with her colour" } }] }, { text: "I'm sorry. Someone from the salon will reply here soon." }]);
    await write(s, { phone: mobile }, text("My colour came out terrible, I'm really upset"));
    await botSaid(s, 1);
    let c = await conv(s);
    expect(Date.parse(c.botPausedUntil!)).toBeGreaterThan(Date.now() + 23.9 * 3_600_000);
    expect((await q("SELECT action, diff FROM audit_logs WHERE tenant_id = $1 AND action = 'inbox.bot_paused'", [s.tenantId]))[0].diff).toEqual({ reason: "unhappy with her colour" });
    // While the team has it, the bot stays out.
    const before = (await asked(s)).length;
    await write(s, { phone: mobile }, text("Hello??"));
    await settle();
    expect((await asked(s)).length).toBe(before);
    expect((await msgs(s, c.id)).map((m) => [m.direction, m.bot, m.body])).toEqual([
      ["inbound", false, "My colour came out terrible, I'm really upset"],
      ["outbound", true, "I'm sorry. Someone from the salon will reply here soon."],
      ["inbound", false, "Hello??"],
    ]);
    // The team hands it back.
    const r = await call(h, "PATCH", `/inbox/${c.id}`, { token: s.token, body: { bot: "resume" } });
    expect(r.body.botPausedUntil).toBeNull();
    await write(s, { phone: mobile }, text("ok thanks, can I book a cut?"));
    await botSaid(s, 2);
    c = await conv(s);
    expect(c.botPausedUntil).toBeNull();
  });

  it("a team reply in the Inbox pauses the bot; the team can pause it by hand too", async () => {
    const s = await waSalon();
    const mobile = phone();
    await write(s, { phone: mobile }, text("What time do you open on Saturday?"));
    await botSaid(s, 1);
    const c = await conv(s);
    expect((await call(h, "POST", `/inbox/${c.id}/messages`, { token: s.token, body: { body: "We open at 10, see you!" } })).status).toBe(201);
    expect(Date.parse((await conv(s)).botPausedUntil!)).toBeGreaterThan(Date.now());
    await write(s, { phone: mobile }, text("Great, thanks"));
    await settle();
    expect((await msgs(s, c.id)).filter((m) => m.bot)).toHaveLength(1);
    // Pause and resume by hand; only WhatsApp chats have the bot.
    expect((await call(h, "PATCH", `/inbox/${c.id}`, { token: s.token, body: { bot: "resume" } })).body.botPausedUntil).toBeNull();
    expect(Date.parse((await call(h, "PATCH", `/inbox/${c.id}`, { token: s.token, body: { bot: "pause" } })).body.botPausedUntil)).toBeGreaterThan(Date.now());
  });

  it("the tools stay inside the salon and the client: another salon's service, another client's booking", async () => {
    const other = await salonIn(h);
    const s = await waSalon();
    const someone = phone();
    // Someone else's booking at this salon.
    const theirs = await call(h, "POST", "/appointments", { token: s.token, body: { serviceIds: [s.svc.cut], staffId: s.staff[1], startsAt: at(DAY, "15:00"), client: { firstName: "Asha", phone: someone } } });
    const theirRef = theirs.body.refCode as string | undefined;
    await script(s, [
      { calls: [{ name: "book_appointment", arguments: { service_ids: [other.svc.cut], staff_id: other.staff[0], starts_at: at(DAY, "12:00") } }] },
      { calls: [{ name: "my_appointments", arguments: {} }, { name: "cancel_appointment", arguments: { ref: theirRef ?? "NOPE00" } }] },
      { text: "Sorry, I couldn't do that." },
    ]);
    await write(s, { phone: phone() }, text("book me the same as my friend and cancel hers"));
    await botSaid(s, 1);
    const reqs = await asked(s);
    expect(outputs(reqs[1]!)[0]).toMatchObject({ success: false, message: "Unknown service: use the ids from list_services" });
    // Each request carries every tool output so far: the last two are this round's.
    const [mine, cancel] = outputs(reqs[2]!).slice(-2);
    expect(mine).toMatchObject({ success: true, data: { bookings: [] } });
    expect(cancel).toMatchObject({ success: false, data: { result: "not_found" } });
    if (theirRef) expect((await q("SELECT status FROM appointments WHERE tenant_id = $1 AND ref_code = $2", [s.tenantId, theirRef]))[0].status).not.toBe("cancelled");
    expect((await q("SELECT count(*)::int AS n FROM appointments WHERE tenant_id = $1", [other.tenantId]))[0].n).toBe(0);
  });

  it("a client known only by Meta's user id can't be booked by number: the tool says so", async () => {
    const s = await waSalon();
    await script(s, [{ calls: [{ name: "book_appointment", arguments: { service_ids: [s.svc.cut], staff_id: s.staff[0], starts_at: at(DAY, "12:00") } }] }, { text: "Please book on our page." }]);
    await write(s, { userId: "IN.1234567890123456" }, text("book a cut at 12"));
    await botSaid(s, 1);
    expect(outputs((await asked(s))[1]!)[0]).toMatchObject({ success: false, message: expect.stringContaining("no phone number") });
  });

  it("OpenAI down: no answer, the message waits in the Inbox for the team", async () => {
    const s = await waSalon();
    await script(s, [{ status: 500 }]);
    await write(s, { phone: phone() }, text("Are you open today?"));
    await settle();
    await settle();
    const c = await conv(s);
    expect((await msgs(s, c.id)).map((m) => m.direction)).toEqual(["inbound"]);
    expect(c.unread).toBe(1);
    expect(c.botPausedUntil).toBeNull();
  });

  it("hears a voice note: downloads it from Meta, writes it down, and answers its words", async () => {
    const s = await waSalon();
    const v = await voiceNote(s);
    await script(s, [{ text: "Sure! Which day suits you?" }], ["kal shaam 5 baje haircut chahiye"]);
    await write(s, { phone: phone() }, v.message);
    await botSaid(s, 1);
    expect(await heard(s)).toEqual([{ model: "gpt-4o-transcribe-diarize", response_format: "diarized_json", chunking_strategy: "auto", file: { name: "voice-note.ogg", type: "audio/ogg", size: v.size } }]);
    const [req] = await asked(s);
    expect(req!.input).toEqual([{ role: "user", content: "[Voice note] kal shaam 5 baje haircut chahiye" }]);
    // The team sees what was said under the voice note.
    const c = await conv(s);
    const [note] = await msgs(s, c.id);
    expect(note!.attachments[0]).toMatchObject({ kind: "voice", transcript: "kal shaam 5 baje haircut chahiye" });
  });

  it("a voice note that can't be heard waits for the team: transcription down, a format it doesn't take, a lost file", async () => {
    const s = await waSalon();
    await script(s, [], ["!500"]);
    await write(s, { phone: phone() }, (await voiceNote(s)).message);
    await settle();
    // AMR (allowed by WhatsApp, not by OpenAI's transcription): not even downloaded.
    await write(s, { phone: phone() }, (await voiceNote(s, "audio/amr")).message);
    // A media id Meta doesn't know.
    await write(s, { phone: phone() }, { type: "audio", audio: { mime_type: "audio/ogg; codecs=opus", id: "999000999", voice: true } });
    await settle();
    expect(await heard(s)).toHaveLength(1);
    expect(await asked(s)).toEqual([]);
    const all = (await call(h, "GET", "/inbox?channel=whatsapp&status=all", { token: s.token })).body.data as { id: string; unread: number }[];
    expect(all).toHaveLength(3);
    for (const c of all) {
      expect(c.unread).toBe(1);
      expect((await msgs(s, c.id)).map((m) => [m.direction, m.attachments[0]?.transcript])).toEqual([["inbound", undefined]]);
    }
  });

  it("with AI replies off, a voice note is only for the team: nothing downloaded or sent to OpenAI", async () => {
    const s = await waSalon(false);
    await write(s, { phone: phone() }, (await voiceNote(s)).message);
    await settle();
    expect(await calls(s)).toEqual([]);
  });

  it("\"Talk to us\" from the menu keeps the bot out of the chat", async () => {
    const s = await waSalon();
    await write(s, { phone: phone() }, { type: "interactive", interactive: { type: "list_reply", list_reply: { id: "menu:human", title: "Talk to us" } } });
    for (let i = 0; i < 100 && !(await conv(s))?.botPausedUntil; i++) await new Promise((r) => setTimeout(r, 50));
    expect(Date.parse((await conv(s)).botPausedUntil!)).toBeGreaterThan(Date.now());
    expect(await asked(s)).toEqual([]);
  });
});
