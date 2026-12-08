// Phase 17 review follow-up (fork F): items 10, 12 and 14.
// - 10, households: a member added for a booking goes again when the booking fails (AI, phone and the WhatsApp Flow);
//   at most 10 people on a number on the AI path too; new_person never falls back to a first name; a number with one
//   holder asks again when the request names someone else; adding locks the holder's row (no double household, no 11th).
// - 12, the greeting's language: "Olá" is Portuguese, "Ola" / "Oi" no longer guess; the hint is written only for a
//   sender without a language of their own, passed to the AI, and kept as the language of a client the booking creates.
// - 14, French money for a Canadian salon ("45,00 $", no-break space): the AI's prices and the knowledge source.
// AI_MODE=fake plays OpenAI (POST /dev/ai/script), CHANNELS_MODE=fake plays Meta, POST /dev/whatsapp/flow the app.
import { createHmac } from "node:crypto";
import { greetingLocale, isGreeting } from "@salon/domain";
import { at, nextWeekday, type Salon, salonIn } from "./booking-fixtures";
import { call, type Harness, openHarness } from "./support";
import { crmDocuments } from "../src/modules/knowledge/crm-source";

const TOKEN = "voice-internal-token-for-tests-0123456789";
const APP_SECRET = "fake-meta-app-secret-for-tests";
const DAY = nextWeekday(2);
const NBSP = " ";

let h: Harness;
beforeAll(async () => {
  h = await openHarness({ VOICE_INTERNAL_TOKEN: TOKEN });
});
afterAll(() => h.close());

const q = async (sql: string, params: unknown[] = []) => (await h.owner.query(sql, params)).rows;
let n = 0;
const canadian = () => `+1416${String(Date.now() % 10_000_000).padStart(7, "0").slice(0, 5)}${String(++n % 100).padStart(2, "0")}`;

async function holderOn(s: Salon, mobile: string, firstName = "Priya") {
  return (await call(h, "POST", "/clients", { token: s.token, body: { firstName, lastName: "Shah", phone: mobile } })).body.id as string;
}
const addMember = (s: Salon, holder: string, firstName: string) => call(h, "POST", `/clients/${holder}/household`, { token: s.token, body: { firstName } });
const onNumber = async (s: Salon, holder: string) =>
  (await q("SELECT first_name FROM clients WHERE tenant_id = $1 AND deleted_at IS NULL AND (id = $2 OR household_id = (SELECT household_id FROM clients WHERE id = $2)) ORDER BY created_at", [s.tenantId, holder])).map((r) => r.first_name as string);

/* ---------------- the phone receptionist's tools (the same SalonPort as the WhatsApp AI) ---------------- */

async function aCall(s: Salon, from: string) {
  const [row] = await q(`INSERT INTO calls (tenant_id, direction, from_e164, to_e164, provider, status, started_at) VALUES ($1, 'inbound', $2, '+15145550100', 'twilio', 'in_progress', now()) RETURNING id`, [s.tenantId, from]);
  return row.id as string;
}
const tool = async (s: Salon, callId: string, name: string, args: Record<string, unknown> = {}) => {
  const r = await call(h, "POST", "/internal/voice/tools", { origin: null, headers: { authorization: `Bearer ${TOKEN}` }, body: { tenantId: s.tenantId, callId, tool: name, args } });
  expect([name, r.status]).toEqual([name, 200]);
  return r.body as { success: boolean; message: string; data?: any }; // eslint-disable-line @typescript-eslint/no-explicit-any -- tool data
};
const book = (s: Salon, callId: string, starts: string, extra: Record<string, unknown> = {}) =>
  tool(s, callId, "book_appointment", { service_ids: [s.svc.cut], staff_id: s.staff[0], starts_at: at(DAY, starts), ...extra });

describe("review item 10: households on the AI path", () => {
  it("a booking that fails removes the person added for it (and the household it started); a retry adds them once", async () => {
    const s = await salonIn(h);
    const mobile = canadian();
    const holder = await holderOn(s, mobile);
    const callId = await aCall(s, mobile);
    // 10:00 with Asha is taken by the holder.
    expect(await book(s, callId, "10:00", { person: "Priya" })).toMatchObject({ success: true });

    // Zoe, new, at the taken time: the booking fails, and Zoe isn't left on the number (nor a one-person household).
    const failed = await book(s, callId, "10:00", { person: "Zoe Shah", new_person: true });
    expect(failed.success).toBe(false);
    expect(await onNumber(s, holder)).toEqual(["Priya"]);
    expect((await q("SELECT household_id FROM clients WHERE id = $1", [holder]))[0].household_id).toBeNull();
    expect(await q("SELECT 1 FROM households WHERE tenant_id = $1 AND deleted_at IS NULL", [s.tenantId])).toEqual([]);

    // The retry at a free time: Zoe once, booked.
    const ok = await book(s, callId, "11:00", { person: "Zoe Shah", new_person: true });
    expect(ok).toMatchObject({ success: true, data: { for: "Zoe Shah" } });
    expect(await onNumber(s, holder)).toEqual(["Priya", "Zoe"]);

    // In an existing household a failure takes only the newcomer away; the household stays.
    const again = await book(s, callId, "11:00", { person: "Kabir", new_person: true });
    expect(again.success).toBe(false);
    expect(await onNumber(s, holder)).toEqual(["Priya", "Zoe"]);
    expect(await q("SELECT 1 FROM households WHERE tenant_id = $1 AND deleted_at IS NULL", [s.tenantId])).toHaveLength(1);
  });

  it("at most 10 people on a number: the AI can't add an eleventh", async () => {
    const s = await salonIn(h);
    const mobile = canadian();
    const holder = await holderOn(s, mobile);
    for (let i = 0; i < 9; i++) expect((await addMember(s, holder, `Kid${i}`)).status).toBe(201);
    const callId = await aCall(s, mobile);
    const r = await book(s, callId, "10:00", { person: "Eleventh", new_person: true });
    expect(r).toMatchObject({ success: false, message: expect.stringContaining("At most 10 people can share one number") });
    expect(await onNumber(s, holder)).toHaveLength(10);
    expect(await q("SELECT 1 FROM appointments WHERE tenant_id = $1", [s.tenantId])).toEqual([]);
  });

  it('new_person never falls back to a first name: "Ana Silva" is someone new next to "Ana"', async () => {
    const s = await salonIn(h);
    const mobile = canadian();
    const holder = await holderOn(s, mobile);
    const ana = (await addMember(s, holder, "Ana")).body.added as string;
    const callId = await aCall(s, mobile);
    const r = await book(s, callId, "10:00", { person: "Ana Silva", new_person: true });
    expect(r).toMatchObject({ success: true, data: { for: "Ana Silva" } });
    const [booked] = await q("SELECT c.id, c.first_name, c.last_name FROM appointments a JOIN clients c ON c.id = a.client_id WHERE a.tenant_id = $1 AND a.ref_code = $2", [s.tenantId, r.data.ref]);
    expect(booked).toMatchObject({ first_name: "Ana", last_name: "Silva" });
    expect(booked.id).not.toBe(ana);
    // Without new_person the first name still finds Ana.
    const plain = await book(s, callId, "11:00", { person: "Ana" });
    expect((await q("SELECT client_id FROM appointments WHERE tenant_id = $1 AND ref_code = $2", [s.tenantId, plain.data.ref]))[0].client_id).toBe(ana);
  });

  it("a number with one holder: a request for someone else asks first; the holder's own name books", async () => {
    const s = await salonIn(h);
    const mobile = canadian();
    const solo = await holderOn(s, mobile, "Solo");
    const callId = await aCall(s, mobile);
    expect(await book(s, callId, "10:00", { person: "Zoe" })).toMatchObject({ success: false, message: expect.stringContaining('"Zoe" isn\'t one of the people on this number (Solo). Ask again') });
    expect(await q("SELECT 1 FROM appointments WHERE tenant_id = $1", [s.tenantId])).toEqual([]);
    const own = await book(s, callId, "10:00", { person: "Solo" });
    expect((await q("SELECT client_id FROM appointments WHERE tenant_id = $1 AND ref_code = $2", [s.tenantId, own.data.ref]))[0].client_id).toBe(solo);
  });

  it("adding locks the holder's row: two at once make one household, and the tenth place goes once", async () => {
    const s = await salonIn(h);
    const holder = await holderOn(s, canadian());
    const [a, b] = await Promise.all([addMember(s, holder, "Anya"), addMember(s, holder, "Kabir")]);
    expect([a.status, b.status]).toEqual([201, 201]);
    expect(await q("SELECT count(DISTINCT household_id)::int AS n FROM clients WHERE tenant_id = $1 AND household_id IS NOT NULL", [s.tenantId])).toEqual([{ n: 1 }]);
    expect(await q("SELECT 1 FROM households WHERE tenant_id = $1", [s.tenantId])).toHaveLength(1);
    expect((await onNumber(s, holder)).sort()).toEqual(["Anya", "Kabir", "Priya"]);

    for (let i = 0; i < 6; i++) expect((await addMember(s, holder, `Kid${i}`)).status).toBe(201);
    // Nine on the number; two ask for the last place at once.
    const last = await Promise.all([addMember(s, holder, "Last1"), addMember(s, holder, "Last2")]);
    expect(last.map((r) => r.status).sort()).toEqual([201, 400]);
    expect(last.find((r) => r.status === 400)!.body.error.code).toBe("HOUSEHOLD_FULL");
    expect(await onNumber(s, holder)).toHaveLength(10);
  });
});

/* ---------------- WhatsApp ---------------- */

type WaSalon = Salon & { wabaId: string; phoneNumberId: string };
type Sent = { method: string; account: string; body: any }; // eslint-disable-line @typescript-eslint/no-explicit-any -- Meta request bodies are checked field by field
type Req = { instructions: string; input: Array<Record<string, any>> }; // eslint-disable-line @typescript-eslint/no-explicit-any -- OpenAI request items

/** A Canadian salon (CAD, English by default) on WhatsApp. */
async function caSalon(opts: { ai?: boolean; locale?: string } = {}): Promise<WaSalon> {
  const s = await salonIn(h, { timezone: "America/Toronto" });
  await q("UPDATE tenants SET country = 'CA', currency = 'CAD', locale = $2 WHERE id = $1", [s.tenantId, opts.locale ?? "en"]);
  const su = (await call(h, "POST", "/dev/whatsapp/signup", { origin: null, body: {} })).body as { code: string; wabaId: string; phoneNumberId: string };
  expect((await call(h, "POST", "/whatsapp/embedded-signup", { token: s.token, body: su })).status).toBe(200);
  if (opts.ai) expect((await call(h, "PUT", "/whatsapp/ai", { token: s.token, body: { enabled: true } })).body.enabled).toBe(true);
  return { ...s, wabaId: su.wabaId, phoneNumberId: su.phoneNumberId };
}
const hook = (payload: string) =>
  h.app.inject({ method: "POST", url: "/api/v1/hooks/whatsapp", headers: { "content-type": "application/json", "x-hub-signature-256": `sha256=${createHmac("sha256", APP_SECRET).update(payload).digest("hex")}` }, payload });
async function write(s: WaSalon, from: string, message: Record<string, unknown>) {
  const value = { messaging_product: "whatsapp", metadata: { display_phone_number: "14165550000", phone_number_id: s.phoneNumberId }, contacts: [{ profile: { name: "Chloé" }, wa_id: from.slice(1) }], messages: [{ from: from.slice(1), id: `wamid.f.${Math.random()}`, timestamp: String(Math.floor(Date.now() / 1000)), ...message }] };
  expect((await hook(JSON.stringify({ object: "whatsapp_business_account", entry: [{ id: s.wabaId, changes: [{ field: "messages", value }] }] }))).statusCode).toBe(200);
}
const text = (body: string) => ({ type: "text", text: { body } });
const tap = (id: string, title = "x") => ({ type: "interactive", interactive: { type: "list_reply", list_reply: { id, title } } });
const sentTo = async (s: WaSalon, to: string) =>
  ((await call(h, "GET", `/dev/channels?provider=whatsapp&account=${s.phoneNumberId}`)).body as { data: Sent[] }).data.filter((c) => c.method === "messages" && c.body.to === to.replace(/^\+/, "")).reverse();
async function answers(s: WaSalon, to: string, count: number) {
  for (let i = 0; i < 100; i++) {
    const m = await sentTo(s, to);
    if (m.length >= count) return m;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`expected ${count} WhatsApp answers to ${to}`);
}
async function next(s: WaSalon, to: string, before: number, type: "list" | "flow") {
  for (let i = 0; i < 100; i++) {
    const m = (await sentTo(s, to)).slice(before).find((x) => x.body.interactive?.type === type);
    if (m) return m;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`no ${type} message to ${to}`);
}
const app = (s: WaSalon, body: Record<string, unknown>) => call(h, "POST", "/dev/whatsapp/flow", { origin: null, body: { phoneNumberId: s.phoneNumberId, ...body } });
const script = async (s: Salon, list: unknown[]) => expect((await call(h, "POST", "/dev/ai/script", { body: { tenantId: s.tenantId, answers: list, transcripts: [] } })).status).toBe(200);
const asked = async (s: Salon) => ((await call(h, "GET", `/dev/ai/calls?tenantId=${s.tenantId}`)).body.data as Array<Req & { transcription?: unknown }>).reverse().filter((c) => !c.transcription);
const outputs = (r: Req) => r.input.filter((i) => i.type === "function_call_output").map((i) => JSON.parse(i.output as string) as { success: boolean; message: string; data: any }); // eslint-disable-line @typescript-eslint/no-explicit-any -- tool data
async function botAnswers(s: WaSalon, count: number) {
  for (let i = 0; i < 200; i++) {
    const r = await asked(s);
    if (r.length >= count) return r;
    await new Promise((res) => setTimeout(res, 50));
  }
  throw new Error(`the model wasn't asked ${count} times`);
}
/** The menu's row titles: the language without the salon's name. */
const rows = (m: Sent) => (m.body.interactive.action.sections[0].rows as Array<{ title: string }>).map((r) => r.title);
const hintKeys = async (s: Salon) => (await h.redis.keys(`wa:bot:lang:${s.tenantId}:*`)).length;
const localeOf = async (s: Salon, ref: string) => (await q("SELECT c.locale FROM appointments a JOIN clients c ON c.id = a.client_id WHERE a.tenant_id = $1 AND a.ref_code = $2", [s.tenantId, ref]))[0]?.locale as string | null;

describe("review item 10: the WhatsApp Flow", () => {
  it("someone else added in the Flow goes again when the booking fails; the retry adds them once", async () => {
    const s = await caSalon();
    expect((await call(h, "POST", "/whatsapp/flows/booking", { token: s.token })).body.status).toBe("published");
    const mobile = canadian();
    const holder = await holderOn(s, mobile);
    expect((await addMember(s, holder, "Anya")).status).toBe(201);
    const day = nextWeekday(4);
    const taken = `${day}T15:00:00.000Z`; // 10:00 in Toronto
    // Both stylists are busy at that time.
    for (const staffId of s.staff) expect((await call(h, "POST", "/appointments", { token: s.token, body: { serviceIds: [s.svc.cut], staffId, startsAt: taken, clientId: holder } })).status).toBe(201);

    await write(s, mobile, tap("menu:book", "Book"));
    await next(s, mobile, 0, "list");
    const before = (await sentTo(s, mobile)).length;
    await write(s, mobile, tap("person:new", "Someone else"));
    const token = (await next(s, mobile, before, "flow")).body.interactive.action.parameters.flow_token as string;
    const step = (starts: string) => app(s, { action: "data_exchange", screen: "CONFIRM", flowToken: token, data: { step: "book", service_ids: [s.svc.cut], staff: "any", starts_at: starts, name: "Kabir Shah", opt_in: false } });

    const failed = (await step(taken)).body.body;
    expect(failed.screen).not.toBe("SUCCESS");
    expect(await onNumber(s, holder)).toEqual(["Priya", "Anya"]);

    const free = `${day}T16:00:00.000Z`;
    expect((await step(free)).body.body.screen).toBe("SUCCESS");
    expect(await onNumber(s, holder)).toEqual(["Priya", "Anya", "Kabir"]);
    const [k] = await q("SELECT c.first_name FROM appointments a JOIN clients c ON c.id = a.client_id WHERE a.tenant_id = $1 AND a.starts_at = $2", [s.tenantId, free]);
    expect(k).toEqual({ first_name: "Kabir" });
  });
});

describe("review item 12: the greeting's language", () => {
  it('"Olá" (accented) is Portuguese; "Ola" and "Oi" no longer guess, and still open the menu', () => {
    expect(greetingLocale("Olá")).toBe("pt");
    expect(greetingLocale("olá!")).toBe("pt");
    expect(greetingLocale("Ola")).toBeNull();
    expect(greetingLocale("Oi")).toBeNull();
    expect(isGreeting("Oi")).toBe(true);
    expect(isGreeting("Ola")).toBe(true);
    expect(greetingLocale("Bonjour")).toBe("fr");
  });

  it('"Ola" from a new number in a French salon: the menu in the salon\'s French, not Portuguese', async () => {
    const s = await caSalon({ locale: "fr" });
    const mobile = canadian();
    await write(s, mobile, text("Ola"));
    const [menu] = await answers(s, mobile, 1);
    const fr = await caSalon();
    const frMobile = canadian();
    await write(fr, frMobile, text("Bonjour"));
    const [frMenu] = await answers(fr, frMobile, 1);
    // The same French menu as a "Bonjour" gets elsewhere (no Portuguese guess, no hint stored).
    expect(rows(menu!)).toEqual(rows(frMenu!));
    expect(await hintKeys(s)).toBe(0);
  });

  it("a client with a language of their own: the greeting writes no hint and the menu stays in their language", async () => {
    const s = await caSalon();
    const mobile = canadian();
    expect((await call(h, "POST", "/clients", { token: s.token, body: { firstName: "Emma", phone: mobile, locale: "en" } })).status).toBe(201);
    expect((await q("SELECT locale FROM clients WHERE tenant_id = $1 AND phone_e164 = $2", [s.tenantId, mobile]))[0].locale).toBe("en");
    const enMobile = canadian();
    await write(s, enMobile, text("Hello"));
    const [enMenu] = await answers(s, enMobile, 1);

    await write(s, mobile, text("Bonjour"));
    const [menu] = await answers(s, mobile, 1);
    expect(rows(menu!)).toEqual(rows(enMenu!));
    expect(await hintKeys(s)).toBe(0);
  });

  it("the Flow: a new client booked after \"Bonjour\" keeps French as their language", async () => {
    const s = await caSalon();
    expect((await call(h, "POST", "/whatsapp/flows/booking", { token: s.token })).body.status).toBe("published");
    const mobile = canadian();
    await write(s, mobile, text("Bonjour"));
    await answers(s, mobile, 1);
    expect(await hintKeys(s)).toBe(1);
    await write(s, mobile, tap("menu:book", "Réserver"));
    const token = (await next(s, mobile, 1, "flow")).body.interactive.action.parameters.flow_token as string;
    const startsAt = `${nextWeekday(4)}T15:00:00.000Z`; // 10:00 in Toronto
    const done = (await app(s, { action: "data_exchange", screen: "CONFIRM", flowToken: token, data: { step: "book", service_ids: [s.svc.cut], staff: "any", starts_at: startsAt, name: "Chloé Tremblay", opt_in: false } })).body.body;
    expect(done.screen).toBe("SUCCESS");
    expect(await localeOf(s, done.data.extension_message_response.params.ref)).toBe("fr");
  });

  it("the AI: the hint reaches it (French instructions, French prices) and a client its booking creates keeps French", async () => {
    const s = await caSalon({ ai: true });
    const mobile = canadian();
    await write(s, mobile, text("Bonjour"));
    await answers(s, mobile, 1);
    await script(s, [
      { calls: [{ name: "list_services", arguments: {} }] },
      { calls: [{ name: "book_appointment", arguments: { service_ids: [s.svc.cut], staff_id: s.staff[0], starts_at: at(DAY, "10:00", "-05:00"), name: "Chloé Tremblay" } }] },
      { text: "C'est réservé !" },
    ]);
    await write(s, mobile, text("Une coupe demain à 10 h, s'il vous plaît"));
    const reqs = await botAnswers(s, 3);
    expect(reqs[0]!.instructions).toContain("Their language is probably French.");
    const services = outputs(reqs[1]!)[0]!;
    expect(services.data.services).toEqual(expect.arrayContaining([expect.objectContaining({ name: "Cut", price: `500,00${NBSP}$` })]));
    const booked = outputs(reqs[2]!).at(-1)!;
    expect(booked).toMatchObject({ success: true });
    expect(await localeOf(s, booked.data.ref)).toBe("fr");
  });

  it("the AI for an English client of a French-speaking salon: English prices, no hint read", async () => {
    const s = await caSalon({ ai: true, locale: "fr" });
    const mobile = canadian();
    expect((await call(h, "POST", "/clients", { token: s.token, body: { firstName: "Emma", phone: mobile, locale: "en" } })).status).toBe(201);
    await h.redis.set(`wa:bot:lang:${s.tenantId}:${mobile}`, "fr", "EX", 60);
    await h.redis.set(`wa:bot:lang:${s.tenantId}:${mobile.slice(1)}`, "fr", "EX", 60);
    await script(s, [{ calls: [{ name: "list_services", arguments: {} }] }, { text: "Cut: CA$500.00" }]);
    await write(s, mobile, text("How much is a cut?"));
    const reqs = await botAnswers(s, 2);
    expect(reqs[0]!.instructions).toContain("Their language is probably English.");
    expect(outputs(reqs[1]!)[0]!.data.services).toEqual(expect.arrayContaining([expect.objectContaining({ name: "Cut", price: "CA$500.00" })]));
  });
});

describe("review item 14: French money for a Canadian salon", () => {
  it("the knowledge source writes prices and a fixed deposit as a French Canadian reads them", async () => {
    const s = await salonIn(h, { timezone: "America/Toronto" });
    await q("UPDATE tenants SET country = 'CA', currency = 'CAD', locale = 'fr' WHERE id = $1", [s.tenantId]);
    expect((await call(h, "PUT", "/payments/connection", { token: s.token, body: { provider: "stripe", secretKey: `sk_test_f${Date.now().toString(36)}abcdefgh`, webhookSecret: `whsec_f${Date.now().toString(36)}abcdefgh` } })).status).toBe(200);
    const cur = (await call(h, "GET", "/booking-settings", { token: s.token })).body;
    const { id: _i, tenantId: _t, createdAt: _c, updatedAt: _u, ...rest } = cur;
    expect((await call(h, "PUT", "/booking-settings", { token: s.token, body: { ...rest, depositMode: "fixed", depositValue: "45" } })).status).toBe(200);
    const all = (await crmDocuments(h.prisma, h.env, s.tenantId)).map((d) => d.content).join("\n");
    expect(all).toContain(`500,00${NBSP}$`);
    expect(all).toContain(`45,00${NBSP}$`);
    expect(all).not.toMatch(/CA\$|₹/);

    // An English Canadian salon: CA$, as before.
    await q("UPDATE tenants SET locale = 'en' WHERE id = $1", [s.tenantId]);
    const en = (await crmDocuments(h.prisma, h.env, s.tenantId)).map((d) => d.content).join("\n");
    expect(en).toContain("CA$500.00");
    expect(en).toContain("CA$45.00");
  });
});
