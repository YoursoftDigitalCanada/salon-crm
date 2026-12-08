// Phase 17 QA, Developer C's WhatsApp-for-Canada work (review log #79; p17-devC-decisions.md): the edges around it.
// - CASL opt-out words on WhatsApp: which spellings count (whole message, case/accents/punctuation aside), what an
//   opt-out does to every channel's marketing (and what it does to service messages), the answer's language, the AI
//   never joining in, and an opt-out in the middle of the booking Flow.
// - The greeting's language ("Bonjour", "SALUT", "Namaste", "Hi", a sentence with "hi" in it), a client's own language
//   winning, and a language we don't have falling back to the salon's.
// - Matching Meta's "1416…" / "9198…" to clients: Canada, the US, India, a number typed with a trunk 0, and two people
//   on one number (the household, acceptance #24).
// - Money in WhatsApp texts: CA$ in English, French per the decisions file, ₹ for an India salon.
// Tests named "PROBE" check something the decisions don't promise: `it.failing` = the wished-for behaviour, which
// passes while the app doesn't do it (and turns red once it does, so the probe is then turned into a real test).
// CHANNELS_MODE=fake plays Meta, AI_MODE=fake plays OpenAI (scripted per salon at /dev/ai/script).
import { createHmac } from "node:crypto";
import { greetingLocale, isGreeting } from "@salon/domain";
import { keywordOf } from "@salon/shared";
import { nextWeekday, type Salon, salonIn } from "./booking-fixtures";
import { call, type Harness, openHarness } from "./support";
import { emailMoney } from "../src/modules/mail/templates";
import { NotifyService } from "../src/modules/messaging/notify.service";

let h: Harness;
let notify: NotifyService;
beforeAll(async () => {
  h = await openHarness();
  notify = h.app.get(NotifyService);
});
// Memory (QA, Phase 17): every API harness starts prom-client's default metrics (server-kit observability.ts
// registerHttpMetrics → collectDefaultMetrics), whose event-loop-lag histogram (perf_hooks monitorEventLoopDelay) is
// never disabled and keeps the async context it was made in: jest's describe tree for this file, and through the
// hooks' closures this file's `h` (the whole Nest app, Prisma, Redis…). Each spec file then stays in memory for the rest
// of a --runInBand run (~100 MB a file, measured). Dropping the references after closing lets the app be collected; the
// real fix belongs in observability.ts (reported).
afterAll(async () => {
  await h.close();
  h = undefined as unknown as Harness;
  notify = undefined as unknown as NotifyService;
});

const APP_SECRET = "fake-meta-app-secret-for-tests";
const q = async (sql: string, params: unknown[] = []) => (await h.owner.query(sql, params)).rows;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Numbers unique to this run: a random 3-digit block plus a counter.
const RUN = String(Math.floor(Math.random() * 900) + 100);
let n = 0;
const seq = () => String(++n).padStart(3, "0");
/** Toronto (416, exchange 2xx). */
const toronto = () => `+14162${RUN.slice(0, 2)}${seq()}${RUN.slice(2)}`;
/** New York (212, exchange 3xx). */
const newYork = () => `+12123${RUN.slice(0, 2)}${seq()}${RUN.slice(2)}`;
/** An Indian mobile (98…). */
const india = () => `+9198${RUN}${seq()}${String(n % 100).padStart(2, "0")}`;

type WaSalon = Salon & { wabaId: string; phoneNumberId: string };
type Sent = { method: string; body: any }; // eslint-disable-line @typescript-eslint/no-explicit-any -- Meta request bodies are checked field by field
type Req = { instructions: string; input: Array<Record<string, unknown>> };

/** A salon with WhatsApp connected. `ca`: Toronto, CAD, in `locale`; otherwise the fixtures' India salon (INR). */
async function waSalon(o: { ca?: boolean; locale?: string; ai?: boolean; approve?: Array<[string, string]> } = {}): Promise<WaSalon> {
  const ca = o.ca ?? true;
  const s = await salonIn(h, ca ? { timezone: "America/Toronto" } : {});
  if (ca) await q("UPDATE tenants SET country = 'CA', currency = 'CAD', locale = $2 WHERE id = $1", [s.tenantId, o.locale ?? "en"]);
  else if (o.locale) await q("UPDATE tenants SET locale = $2 WHERE id = $1", [s.tenantId, o.locale]);
  const su = (await call(h, "POST", "/dev/whatsapp/signup", { origin: null, body: {} })).body as { code: string; wabaId: string; phoneNumberId: string };
  expect((await call(h, "POST", "/whatsapp/embedded-signup", { token: s.token, body: su })).status).toBe(200);
  for (const [event, locale] of o.approve ?? []) {
    expect((await call(h, "POST", `/whatsapp/templates/${event}/submit?locale=${locale}`, { token: s.token })).status).toBe(200);
    const [tpl] = await q("SELECT name FROM wa_templates WHERE tenant_id = $1 AND event_key = $2 AND language = $3 ORDER BY created_at DESC LIMIT 1", [s.tenantId, event, locale]);
    expect((await call(h, "POST", "/dev/whatsapp/template-review", { origin: null, body: { wabaId: su.wabaId, name: tpl.name, language: locale, event: "APPROVED" } })).status).toBe(200);
  }
  if (o.ai) expect((await call(h, "PUT", "/whatsapp/ai", { token: s.token, body: { enabled: true } })).body).toMatchObject({ enabled: true });
  return { ...s, wabaId: su.wabaId, phoneNumberId: su.phoneNumberId };
}
const hook = (payload: string) =>
  h.app.inject({ method: "POST", url: "/api/v1/hooks/whatsapp", headers: { "content-type": "application/json", "x-hub-signature-256": `sha256=${createHmac("sha256", APP_SECRET).update(payload).digest("hex")}` }, payload });
/** A message as Meta sends it: `from` and wa_id are the digits, no "+". */
async function write(s: WaSalon, e164: string, message: Record<string, unknown>, name = "Chloé") {
  const digits = e164.replace(/^\+/, "");
  const value = { messaging_product: "whatsapp", metadata: { display_phone_number: "14165550000", phone_number_id: s.phoneNumberId }, contacts: [{ profile: { name }, wa_id: digits }], messages: [{ from: digits, id: `wamid.qa17c.${Math.random()}`, timestamp: String(Math.floor(Date.now() / 1000)), ...message }] };
  expect((await hook(JSON.stringify({ object: "whatsapp_business_account", entry: [{ id: s.wabaId, changes: [{ field: "messages", value }] }] }))).statusCode).toBe(200);
}
const text = (body: string) => ({ type: "text", text: { body } });
const tap = (id: string, title = "x") => ({ type: "interactive", interactive: { type: "list_reply", list_reply: { id, title } } });
const sentTo = async (s: WaSalon, e164: string) =>
  ((await call(h, "GET", `/dev/channels?provider=whatsapp&account=${s.phoneNumberId}`)).body as { data: Sent[] }).data.filter((c) => c.method === "messages" && c.body.to === e164.slice(1)).reverse();
/** Sends what's queued and waits for `count` WhatsApp messages to this number. */
async function answers(s: WaSalon, e164: string, count: number) {
  for (let i = 0; i < 100; i++) {
    for (const r of await q("SELECT id FROM notification_log WHERE tenant_id = $1 AND channel = 'whatsapp' AND status = 'queued'", [s.tenantId])) await notify.attempt(s.tenantId, r.id);
    const m = await sentTo(s, e164);
    if (m.length >= count) return m;
    await sleep(50);
  }
  throw new Error(`expected ${count} WhatsApp messages to ${e164}, got ${(await sentTo(s, e164)).length}`);
}
/** Gives the app a moment, then sends anything queued: for checking that nothing (more) went. */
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
  (await q("SELECT opt_in_marketing, opt_in_whatsapp, opt_in_sms, opt_in_email, marketing_unsubscribed_at FROM clients WHERE id = $1", [id]))[0] as { opt_in_marketing: boolean; opt_in_whatsapp: boolean; opt_in_sms: boolean; opt_in_email: boolean; marketing_unsubscribed_at: Date | null };
const ALL_IN = { optInMarketing: true, optInWhatsapp: true, optInSms: true, optInEmail: true };
const script = async (s: Salon, answersOfAi: unknown[]) => expect((await call(h, "POST", "/dev/ai/script", { body: { tenantId: s.tenantId, answers: answersOfAi } })).status).toBe(200);
const aiCalls = async (s: Salon) => ((await call(h, "GET", `/dev/ai/calls?tenantId=${s.tenantId}`)).body.data as Array<Req & { transcription?: unknown }>).filter((c) => !c.transcription).reverse();
const convOf = async (s: Salon, e164: string) => ((await call(h, "GET", "/inbox?channel=whatsapp&status=all", { token: s.token })).body.data as Array<{ id: string; address: string; client: { id: string } | null }>).find((c) => c.address === e164);

/* =============================== CASL opt-out words =============================== */

describe("opt-out words (keywordOf): the whole message, case, accents and punctuation aside", () => {
  it.each([
    ["STOP", "stop"],
    ["stop", "stop"],
    ["Stop.", "stop"],
    ["  stop!  ", "stop"],
    ["ARRÊT", "stop"],
    ["arrêt", "stop"],
    ["Arrêt.", "stop"],
    ["arret", "stop"],
    ["ARRET", "stop"],
    ["UNSUBSCRIBE", "stop"],
    ["unsubscribe", "stop"],
    ["START", "start"],
    ["start", "start"],
    ["Start!", "start"],
    ["UNSTOP", "start"],
  ])("%j → %s", (word, kw) => {
    expect(keywordOf(word)).toBe(kw);
  });

  it('a sentence is not a keyword: "STOP please", "please stop", "stop the 5pm booking", "don\'t stop"', () => {
    for (const s of ["STOP please", "please stop", "stop the 5pm booking", "don't stop", "Arrêt svp", "Hi"]) expect([s, keywordOf(s)]).toEqual([s, null]);
  });

  // Coordinator's decision: Twilio's CANCEL / END / QUIT are opt-outs on a text number only; on WhatsApp a client
  // answering a reminder with "Cancel" means the booking, so it goes to the bot / AI / team.
  it('"Cancel", "END" and "quit" are opt-outs by text message only, not on WhatsApp; STOPALL is both', () => {
    expect(["Cancel", "END", "quit", "STOPALL"].map((w) => keywordOf(w, "whatsapp"))).toEqual([null, null, null, "stop"]);
    expect(["Cancel", "END", "quit", "STOPALL"].map((w) => keywordOf(w, "sms"))).toEqual(["stop", "stop", "stop", "stop"]);
  });

  it("the French DÉSABONNER / DESABONNER opts out and RECOMMENCER opts back in, on WhatsApp", () => {
    expect([keywordOf("DÉSABONNER", "whatsapp"), keywordOf("desabonner", "whatsapp"), keywordOf("Désabonner.", "whatsapp")]).toEqual(["stop", "stop", "stop"]);
    expect([keywordOf("RECOMMENCER", "whatsapp"), keywordOf("recommencer!", "whatsapp")]).toEqual(["start", "start"]);
  });
});

describe("an opt-out on WhatsApp (CASL)", () => {
  it("each spelling opts a client out of every channel's marketing, is answered once, in the right language", async () => {
    const s = await waSalon();
    // [what the client writes, the client's own language, the answer's start]
    const cases: Array<[string, string | null, RegExp]> = [
      ["STOP", null, /^You won't get offers from /],
      ["stop", null, /^You won't get offers from /],
      ["Stop.", null, /^You won't get offers from /],
      ["UNSUBSCRIBE", null, /^You won't get offers from /],
      // No language of their own: a French word gets the French answer.
      ["ARRÊT", null, /^Vous ne recevrez plus d'offres de /],
      ["arret", null, /^Vous ne recevrez plus d'offres de /],
      ["Arrêt.", null, /^Vous ne recevrez plus d'offres de /],
      // The client's own language wins over the word's.
      ["ARRÊT", "en", /^You won't get offers from /],
      ["STOP", "fr", /^Vous ne recevrez plus d'offres de /],
      ["STOP", "hi", /^अब आपको .+ से ऑफ़र नहीं मिलेंगे/],
      ["STOP", "es", /^Ya no recibirás ofertas de /],
    ];
    for (const [word, locale, answer] of cases) {
      const p = toronto();
      const id = await client(s, { phone: p, ...ALL_IN, ...(locale ? { locale } : {}) });
      await write(s, p, text(word));
      expect([word, locale, await consent(id)]).toEqual([word, locale, { opt_in_marketing: false, opt_in_whatsapp: false, opt_in_sms: false, opt_in_email: false, marketing_unsubscribed_at: expect.any(Date) }]);
      const [a] = await answers(s, p, 1);
      expect([word, locale, bodyOf(a!)]).toEqual([word, locale, expect.stringMatching(answer)]);
      expect(await settled(s, p)).toHaveLength(1);
    }
    // Audited as the client's own, with their words.
    expect((await q("SELECT count(*)::int AS n FROM audit_logs WHERE tenant_id = $1 AND action = 'client.unsubscribe' AND diff->>'source' = 'keyword' AND diff->>'channel' = 'whatsapp'", [s.tenantId]))[0].n).toBe(cases.length);
  });

  it("no language of the client's and an English word in a French salon: the salon's French", async () => {
    const s = await waSalon({ locale: "fr" });
    const p = toronto();
    await client(s, { phone: p, optInWhatsapp: true });
    await write(s, p, text("STOP"));
    expect(bodyOf((await answers(s, p, 1))[0]!)).toMatch(/^Vous ne recevrez plus d'offres de /);
  });

  it("a second STOP keeps the first unsubscribe time; START brings back WhatsApp + marketing only, in the client's language", async () => {
    const s = await waSalon();
    const p = toronto();
    const id = await client(s, { phone: p, ...ALL_IN, locale: "fr" });
    await write(s, p, text("STOP"));
    const first = (await consent(id)).marketing_unsubscribed_at!;
    await answers(s, p, 1);
    await sleep(20);
    await write(s, p, text("ARRÊT"));
    await answers(s, p, 2);
    expect((await consent(id)).marketing_unsubscribed_at!.getTime()).toBe(first.getTime());

    await write(s, p, text("start"));
    expect(bodyOf((await answers(s, p, 3))[2]!)).toMatch(/^Vous recevrez à nouveau les offres de /);
    expect(await consent(id)).toMatchObject({ opt_in_marketing: true, opt_in_whatsapp: true, opt_in_sms: false, opt_in_email: false });
  });

  it("STOP from a number that isn't a client is answered once and kept: a client made later with that number starts opted out", async () => {
    const s = await waSalon();
    const p = toronto();
    await write(s, p, text("STOP"));
    expect((await answers(s, p, 1)).map(bodyOf)).toEqual([expect.stringMatching(/^You won't get offers from /)]);
    expect(await settled(s, p)).toHaveLength(1);
    expect(await convOf(s, p)).toMatchObject({ address: p, client: null });
    const id = await client(s, { phone: p, ...ALL_IN });
    expect(await consent(id)).toMatchObject({ opt_in_marketing: false, opt_in_whatsapp: false, marketing_unsubscribed_at: expect.any(Date) });
  });

  it('"Cancel" on WhatsApp is not an opt-out: the client stays opted in, gets no STOP answer, and the AI gets the message', async () => {
    const s = await waSalon({ ai: true });
    await script(s, [{ text: "Which booking would you like to cancel?" }]);
    const p = toronto();
    const id = await client(s, { phone: p, ...ALL_IN });
    await write(s, p, text("Cancel"));
    for (let i = 0; i < 60 && !(await aiCalls(s)).length; i++) await sleep(50);
    expect((await aiCalls(s)).length).toBeGreaterThan(0);
    expect(await consent(id)).toMatchObject({ opt_in_marketing: true, opt_in_whatsapp: true, marketing_unsubscribed_at: null });
    const said = (await answers(s, p, 1)).map(bodyOf);
    expect(said).toEqual(["Which booking would you like to cancel?"]);
  });

  it("after an opt-out (even with a visit last week, i.e. implied consent): no campaign on WhatsApp, email or SMS", async () => {
    const s = await waSalon();
    const [a, b] = [toronto(), toronto()];
    const quits = await client(s, { phone: a, email: `quits.${RUN}.${seq()}@example.com`, ...ALL_IN });
    await client(s, { firstName: "Liam", phone: b, email: `stays.${RUN}.${seq()}@example.com`, ...ALL_IN });
    await q("UPDATE clients SET last_visit_at = now() - interval '7 days' WHERE id = $1", [quits]);
    const before = await Promise.all(["whatsapp", "email", "sms"].map(async (ch) => (await call(h, "GET", `/campaigns/audience?channel=${ch}`, { token: s.token })).body.consenting));
    expect(before).toEqual([2, 2, 2]);
    await write(s, a, text("UNSUBSCRIBE"));
    await answers(s, a, 1);
    const after = await Promise.all(["whatsapp", "email", "sms"].map(async (ch) => (await call(h, "GET", `/campaigns/audience?channel=${ch}`, { token: s.token })).body.consenting));
    expect(after).toEqual([1, 1, 1]);
  });

  it("service messages after an opt-out: no WhatsApp e-bill (STOP cleared the WhatsApp opt-in); the bill goes by email at once", async () => {
    const s = await waSalon({ approve: [["payment_receipt", "en"]] });
    const p = toronto();
    const id = await client(s, { phone: p, email: `bill.${RUN}.${seq()}@example.com`, ...ALL_IN });
    await write(s, p, text("STOP"));
    await answers(s, p, 1);
    const open = await call(h, "POST", "/sales", { token: s.token, body: { clientId: id, items: [{ type: "service", refId: s.svc.cut, staffId: s.staff[0] }] } });
    expect((await call(h, "POST", `/sales/${open.body.id}/payments`, { token: s.token, body: { payments: [{ method: "card", amount: open.body.total }] } })).status).toBeLessThan(300);
    // Only the STOP answer went on WhatsApp; the e-bill is an email (ebill.service, Phase 17: a client who can't get
    // WhatsApp gets the bill by email at once).
    expect(await settled(s, p)).toHaveLength(1);
    let rows: Array<{ channel: string }> = [];
    for (let i = 0; i < 60 && !rows.length; i++) {
      rows = await q("SELECT channel FROM notification_log WHERE tenant_id = $1 AND client_id = $2 AND event = 'payment_receipt'", [s.tenantId, id]);
      if (!rows.length) await sleep(50);
    }
    expect(rows).toEqual([{ channel: "email" }]);
    // The till's buttons still send it: a service message the client asks for at the counter.
    expect((await call(h, "POST", `/sales/${open.body.id}/send`, { token: s.token, body: { channel: "email" } })).status).toBe(200);
  });

  it("the AI (on for this salon) never answers an opt-out word, a START, or a STOP from a stranger", async () => {
    const s = await waSalon({ ai: true });
    await script(s, [{ text: "AI SHOULD NOT SAY THIS 1" }, { text: "AI SHOULD NOT SAY THIS 2" }, { text: "AI SHOULD NOT SAY THIS 3" }, { text: "AI SHOULD NOT SAY THIS 4" }, { text: "AI SHOULD NOT SAY THIS 5" }]);
    const known = toronto();
    await client(s, { phone: known, ...ALL_IN });
    for (const w of ["stop", "Arrêt.", "UNSUBSCRIBE", "START"]) {
      await write(s, known, text(w));
      await sleep(150);
    }
    const stranger = toronto();
    await write(s, stranger, text("STOP"));
    await settled(s, known);
    expect(await aiCalls(s)).toEqual([]);
    expect(await q("SELECT m.body FROM messages m JOIN conversations c ON c.id = m.conversation_id WHERE c.tenant_id = $1 AND m.direction = 'outbound' AND m.bot", [s.tenantId])).toEqual([]);
    const said = (await answers(s, known, 4)).map(bodyOf);
    expect(said.every((t) => !/AI SHOULD NOT/.test(t))).toBe(true);
  });

  it.failing('PROBE: "STOP please" opts the client out (today it is not a keyword: the client stays opted in and the AI gets it)', async () => {
    const s = await waSalon();
    const p = toronto();
    const id = await client(s, { phone: p, ...ALL_IN });
    await write(s, p, text("STOP please"));
    await sleep(300);
    expect((await consent(id)).opt_in_whatsapp).toBe(false);
  });

  it("mid-Flow: STOP while the booking Flow is open opts out; the booking still completes and its answer is sent; no WhatsApp opt-in ticked = still out", async () => {
    const s = await waSalon();
    expect((await call(h, "POST", "/whatsapp/flows/booking", { token: s.token })).body.status).toBe("published");
    const p = toronto();
    const id = await client(s, { phone: p, ...ALL_IN });
    await write(s, p, tap("menu:book", "Book"));
    const token = (await answers(s, p, 1))[0]!.body.interactive.action.parameters.flow_token as string;
    await write(s, p, text("STOP"));
    expect(bodyOf((await answers(s, p, 2))[1]!)).toMatch(/^You won't get offers from /);
    const day = nextWeekday(3);
    const startsAt = `${day}T15:00:00.000Z`;
    const app = (body: Record<string, unknown>) => call(h, "POST", "/dev/whatsapp/flow", { origin: null, body: { phoneNumberId: s.phoneNumberId, ...body } });
    const done = (await app({ action: "data_exchange", screen: "CONFIRM", flowToken: token, data: { step: "book", service_ids: [s.svc.cut], staff: s.staff[0], starts_at: startsAt, name: "Chloé Tremblay", opt_in: false } })).body.body;
    expect(done.screen).toBe("SUCCESS");
    expect(bodyOf((await answers(s, p, 3))[2]!)).toMatch(/^Booked! /);
    expect(await consent(id)).toMatchObject({ opt_in_marketing: false, opt_in_whatsapp: false, marketing_unsubscribed_at: expect.any(Date) });
    expect((await q("SELECT count(*)::int AS n FROM appointments WHERE client_id = $1 AND source = 'whatsapp'", [id]))[0].n).toBe(1);
  });

  // The Flow's tick box says "booking updates and reminders"; it sets opt_in_whatsapp, which consentOf also reads as
  // express consent to WhatsApp *marketing*. After a STOP, ticking it re-admits the client to WhatsApp campaigns.
  it("mid-Flow: ticking the Flow's booking-updates box after a STOP doesn't count as consent to WhatsApp marketing", async () => {
    const s = await waSalon();
    await call(h, "POST", "/whatsapp/flows/booking", { token: s.token });
    const p = toronto();
    await client(s, { phone: p, ...ALL_IN });
    await write(s, p, tap("menu:book", "Book"));
    const token = (await answers(s, p, 1))[0]!.body.interactive.action.parameters.flow_token as string;
    await write(s, p, text("STOP"));
    await answers(s, p, 2);
    const day = nextWeekday(4);
    const done = (await call(h, "POST", "/dev/whatsapp/flow", { origin: null, body: { phoneNumberId: s.phoneNumberId, action: "data_exchange", screen: "CONFIRM", flowToken: token, data: { step: "book", service_ids: [s.svc.cut], staff: s.staff[0], starts_at: `${day}T15:00:00.000Z`, name: "Chloé", opt_in: true } } })).body.body;
    expect(done.screen).toBe("SUCCESS");
    expect((await call(h, "GET", "/campaigns/audience?channel=whatsapp", { token: s.token })).body.consenting).toBe(0);
  });
});

/* =============================== the greeting's language =============================== */

describe("greetingLocale", () => {
  it.each([
    ["Bonjour", "fr"],
    ["bonjour!", "fr"],
    ["SALUT", "fr"],
    ["Salut !", "fr"],
    ["Namaste", "hi"],
    ["namaste 🙏", "hi"],
    ["नमस्ते", "hi"],
    ["Hola", "es"],
    ["Hi", null],
    ["hello", null],
    ["menu", null],
  ])("%j → %s", (said, locale) => {
    expect(greetingLocale(said)).toBe(locale);
  });

  it('a sentence with "hi" or "bonjour" in it isn\'t a greeting: no menu, no language', () => {
    for (const s of ["this is Chris", "Hi, this is Chris", "hi can I book", "Bonjour, c'est Chloé", "Guten Tag", "", null]) {
      expect([s, isGreeting(s), greetingLocale(s)]).toEqual([s, false, null]);
    }
  });
});

describe("the menu's language", () => {
  const menuText = async (s: WaSalon, p: string, said: string, count = 1) => {
    await write(s, p, text(said));
    return bodyOf((await answers(s, p, count))[count - 1]!);
  };

  it('new numbers: "Bonjour" / "bonjour!" / "SALUT" → French, "Namaste" → Hindi, "Hi" → the salon\'s English', async () => {
    const s = await waSalon();
    expect(await menuText(s, toronto(), "Bonjour")).toMatch(/^Bonjour ! Bienvenue chez /);
    expect(await menuText(s, toronto(), "bonjour!")).toMatch(/^Bonjour ! Bienvenue chez /);
    expect(await menuText(s, toronto(), "SALUT")).toMatch(/^Bonjour ! Bienvenue chez /);
    const hi = await menuText(s, toronto(), "Namaste");
    expect(hi).toMatch(/[ऀ-ॿ]/);
    const en = await menuText(s, toronto(), "Hi");
    expect(en).not.toMatch(/^Bonjour|[ऀ-ॿ]/);
    expect(en).toMatch(/[A-Za-z]/);
  });

  it('"this is Chris" from a new number: no menu, it goes to the Inbox', async () => {
    const s = await waSalon();
    const p = toronto();
    await write(s, p, text("this is Chris"));
    expect(await settled(s, p)).toEqual([]);
    expect(await convOf(s, p)).toMatchObject({ address: p });
  });

  it("an existing client keeps their own language: English client says Bonjour → English; French client says Hi → French", async () => {
    const s = await waSalon();
    const en = toronto();
    await client(s, { phone: en, locale: "en" });
    expect(await menuText(s, en, "Bonjour")).not.toMatch(/^Bonjour/);
    const fr = toronto();
    await client(s, { phone: fr, locale: "fr" });
    expect(await menuText(s, fr, "Hi")).toMatch(/^Bonjour ! Bienvenue chez /);
    const hi = toronto();
    await client(s, { phone: hi, locale: "hi" });
    expect(await menuText(s, hi, "SALUT")).toMatch(/[ऀ-ॿ]/);
  });

  it("a language the bot has no words for falls back to the salon's (here French)", async () => {
    const s = await waSalon({ locale: "fr" });
    // "Hallo" isn't a greeting we know: Inbox, no menu.
    const de = toronto();
    await write(s, de, text("Hallo"));
    expect(await settled(s, de)).toEqual([]);
    // "Hi" in a French salon from a new number: French.
    expect(await menuText(s, toronto(), "Hi")).toMatch(/^Bonjour ! Bienvenue chez /);
    // A client whose stored language the bot has no texts for (de is not a MESSAGE_LOCALE): the salon's French.
    const p = toronto();
    const id = await client(s, { phone: p });
    await q("UPDATE clients SET locale = 'de' WHERE id = $1", [id]);
    expect(await menuText(s, p, "Hello")).toMatch(/^Bonjour ! Bienvenue chez /);
  });

  it('documents: the greeting\'s language sticks for 24 h, so "Bonjour" then "Hi" keeps French', async () => {
    const s = await waSalon();
    const p = toronto();
    expect(await menuText(s, p, "Bonjour")).toMatch(/^Bonjour/);
    expect(await menuText(s, p, "Hi", 2)).toMatch(/^Bonjour ! Bienvenue chez /);
    // "Namaste" moves it to Hindi.
    expect(await menuText(s, p, "Namaste", 3)).toMatch(/[ऀ-ॿ]/);
  });
});

/* =============================== numbers =============================== */

describe("Meta's number matched to the client", () => {
  const linked = async (s: WaSalon, e164: string, id: string, metaFrom?: string) => {
    await write(s, metaFrom ?? e164, text("Can I come at 4 today?"));
    expect(await convOf(s, e164)).toMatchObject({ address: e164, client: { id } });
  };

  it("Canada and the US (+1), as stored and as Meta sends them (no +)", async () => {
    const s = await waSalon();
    const ca = toronto();
    await linked(s, ca, await client(s, { phone: ca }));
    const us = newYork();
    await linked(s, us, await client(s, { firstName: "Ava", phone: us }));
  });

  it("a number typed the local way is stored in E.164 and still matched: (416) 2…, 212-3… in a Canadian salon", async () => {
    const s = await waSalon();
    const ca = toronto();
    const typed = `(${ca.slice(2, 5)}) ${ca.slice(5, 8)}-${ca.slice(8)}`;
    const id = await client(s, { phone: typed });
    expect((await q("SELECT phone_e164 FROM clients WHERE id = $1", [id]))[0].phone_e164).toBe(ca);
    await linked(s, ca, id);
    const us = newYork();
    const usId = await client(s, { firstName: "Ava", phone: `${us.slice(2, 5)}-${us.slice(5, 8)}-${us.slice(8)}` });
    expect((await q("SELECT phone_e164 FROM clients WHERE id = $1", [usId]))[0].phone_e164).toBe(us);
  });

  it("India (+91): stored +91…, Meta sends 91…; typed with the trunk 0 (0 98…) in an India salon it is read as +91", async () => {
    const s = await waSalon({ ca: false });
    const a = india();
    await linked(s, a, await client(s, { phone: a }));
    const b = india();
    const id = await client(s, { firstName: "Ravi", phone: `0${b.slice(3, 8)} ${b.slice(8)}` });
    expect((await q("SELECT phone_e164 FROM clients WHERE id = $1", [id]))[0].phone_e164).toBe(b);
    await linked(s, b, id);
  });

  it("a Canadian number typed with a leading 0 is refused, with a Canadian example", async () => {
    const s = await waSalon();
    const ca = toronto();
    const r = await call(h, "POST", "/clients", { token: s.token, body: { firstName: "Zero", phone: `0${ca.slice(2)}` } });
    expect(r.status).toBe(400);
    expect(JSON.stringify(r.body)).toMatch(/\+1 /);
    expect(JSON.stringify(r.body)).not.toMatch(/\+91/);
  });
});

describe("two people on one number (acceptance #24, the household)", () => {
  it("a second client with the same number is refused (409 PHONE_TAKEN, naming the holder)", async () => {
    const s = await waSalon();
    const p = toronto();
    const maya = await client(s, { firstName: "Maya", phone: p });
    const r = await call(h, "POST", "/clients", { token: s.token, body: { firstName: "Leo", phone: p } });
    expect(r.status).toBe(409);
    expect(r.body.error ?? r.body).toMatchObject({ code: "PHONE_TAKEN" });
    expect(JSON.stringify(r.body)).toContain(maya);
  });

  it("the household API: add a family member on the number, list them (holder first), the WhatsApp chat stays the holder's", async () => {
    const s = await waSalon();
    const p = toronto();
    const maya = await client(s, { firstName: "Maya", lastName: "Patel", phone: p });
    const add = await call(h, "POST", `/clients/${maya}/household`, { token: s.token, body: { firstName: "Leo", lastName: "Patel" } });
    expect(add.status).toBeLessThan(300);
    const view = (await call(h, "GET", `/clients/${maya}/household`, { token: s.token })).body as { phone: string; members: Array<{ firstName: string; holdsNumber: boolean }> };
    expect(view).toMatchObject({ phone: p, members: [{ firstName: "Maya", holdsNumber: true }, { firstName: "Leo", holdsNumber: false }] });
    await write(s, p, text("Can I book for my son?"));
    expect(await convOf(s, p)).toMatchObject({ client: { id: maya } });
  });

  it("the WhatsApp AI is told several people share the number, and whom to ask about", async () => {
    const s = await waSalon({ ai: true });
    const p = toronto();
    const maya = await client(s, { firstName: "Maya", lastName: "Patel", phone: p });
    await call(h, "POST", `/clients/${maya}/household`, { token: s.token, body: { firstName: "Leo" } });
    await script(s, [{ text: "Who is the booking for: Maya or Leo?" }]);
    await write(s, p, text("haircut tomorrow at 5?"));
    for (let i = 0; i < 60 && !(await aiCalls(s)).length; i++) await sleep(50);
    expect((await aiCalls(s))[0]!.instructions).toMatch(/share this phone number: Maya, Leo/);
  });

  it("book_appointment with person \"Leo\" books Leo's profile, not the number's holder", async () => {
    const s = await waSalon({ ai: true });
    const p = toronto();
    const maya = await client(s, { firstName: "Maya", lastName: "Patel", phone: p });
    const added = await call(h, "POST", `/clients/${maya}/household`, { token: s.token, body: { firstName: "Leo" } });
    const leo = added.body.added as string;
    const day = nextWeekday(3);
    await script(s, [{ calls: [{ name: "book_appointment", arguments: { service_ids: [s.svc.cut], staff_id: s.staff[0], starts_at: `${day}T16:00:00.000Z`, person: "Leo" } }] }, { text: "Booked for Leo." }]);
    await write(s, p, text("book Leo at 11"));
    let rows: Array<{ client_id: string }> = [];
    for (let i = 0; i < 100 && !rows.length; i++) {
      rows = await q("SELECT client_id FROM appointments WHERE tenant_id = $1 AND source = 'whatsapp'", [s.tenantId]);
      if (!rows.length) await sleep(50);
    }
    expect(rows.map((r) => r.client_id)).toEqual([leo]);
  });

  it('the person is matched without case or accents ("LÉO " → Leo); a name nobody has isn\'t booked under the holder', async () => {
    const s = await waSalon({ ai: true });
    const p = toronto();
    const maya = await client(s, { firstName: "Maya", lastName: "Patel", phone: p });
    const leo = (await call(h, "POST", `/clients/${maya}/household`, { token: s.token, body: { firstName: "Léo" } })).body.added as string;
    const day = nextWeekday(4);
    await script(s, [
      { calls: [{ name: "book_appointment", arguments: { service_ids: [s.svc.cut], staff_id: s.staff[0], starts_at: `${day}T16:00:00.000Z`, person: "Zed" } }] },
      { calls: [{ name: "book_appointment", arguments: { service_ids: [s.svc.cut], staff_id: s.staff[0], starts_at: `${day}T16:30:00.000Z`, person: "LÉO " } }] },
      { text: "Booked for Léo." },
    ]);
    await write(s, p, text("book for my son"));
    let rows: Array<{ client_id: string; starts_at: Date }> = [];
    for (let i = 0; i < 100 && !rows.length; i++) {
      rows = await q("SELECT client_id, starts_at FROM appointments WHERE tenant_id = $1 AND source = 'whatsapp'", [s.tenantId]);
      if (!rows.length) await sleep(50);
    }
    await sleep(300);
    rows = await q("SELECT client_id, starts_at FROM appointments WHERE tenant_id = $1 AND source = 'whatsapp' ORDER BY starts_at", [s.tenantId]);
    expect(rows.map((r) => [r.client_id, r.starts_at.toISOString()])).toEqual([[leo, `${day}T16:30:00.000Z`]]);
  });
});

/* =============================== money =============================== */

// The coordinator's decision (Phase 17): French messages for a CAD salon show the amount as in Quebec, fr-CA
// "45,00 $" (a no-break space before "$", and as the thousands separator). Other languages and currencies stay en-US.
const NBSP = "\u00a0";

describe("money in WhatsApp texts", () => {
  it("emailMoney: CA$ in English, French per the decisions, ₹ for INR (any language), $ never for INR", () => {
    expect(emailMoney("45", "CAD")).toBe("CA$45.00");
    expect(emailMoney("45", "CAD", "en")).toBe("CA$45.00");
    expect(emailMoney("1234.5", "CAD", "en")).toBe("CA$1,234.50");
    expect(emailMoney("45", "CAD", "fr")).toBe(`45,00${NBSP}$`);
    expect(emailMoney("1234.5", "CAD", "fr")).toBe(`1${NBSP}234,50${NBSP}$`);
    expect(emailMoney("45", "INR", "en")).toBe("₹45.00");
    expect(emailMoney("45", "INR", "hi")).toBe("₹45.00");
    expect(emailMoney("45", "INR", "fr")).toBe("₹45.00");
    expect(emailMoney("1234.5", "INR", "en")).toBe("₹1,234.50");
  });

  it("the menu's prices: English CAD salon → CA$500.00; French menu per the decisions; India salon → ₹500.00, no CA$", async () => {
    const ca = await waSalon();
    const en = toronto();
    await write(ca, en, tap("menu:prices", "Prices"));
    const enPrices = bodyOf((await answers(ca, en, 1))[0]!);
    expect(enPrices).toMatch(/Cut: CA\$500\.00/);
    expect(enPrices).not.toMatch(/₹|INR|Rs\.?\s?\d/);

    const fr = toronto();
    await write(ca, fr, text("Bonjour"));
    await answers(ca, fr, 1);
    await write(ca, fr, tap("menu:prices", "Tarifs"));
    const frPrices = bodyOf((await answers(ca, fr, 2))[1]!);
    expect(frPrices).toContain(`Cut: 500,00${NBSP}$`);
    expect(frPrices).not.toMatch(/₹|INR/);

    const ind = await waSalon({ ca: false });
    const p = india();
    await write(ind, p, tap("menu:prices", "Prices"));
    const inPrices = bodyOf((await answers(ind, p, 1))[0]!);
    expect(inPrices).toMatch(/Cut: ₹500\.00/);
    expect(inPrices).not.toMatch(/CA\$|\$/);
  });

  it("the e-bill: English CAD → CA$, French CAD per the decisions, India (en) → ₹", async () => {
    const amountOf = (m: Sent) => (m.body.template.components as Array<{ type: string; parameters: Array<{ text?: string }> }>).find((c) => c.type === "body")!.parameters.map((x) => x.text ?? "").join(" | ");
    const bill = async (s: WaSalon, phone: string, locale: string) => {
      const id = await client(s, { phone, locale, optInWhatsapp: true });
      const open = await call(h, "POST", "/sales", { token: s.token, body: { clientId: id, items: [{ type: "service", refId: s.svc.cut, staffId: s.staff[0] }] } });
      await call(h, "POST", `/sales/${open.body.id}/payments`, { token: s.token, body: { payments: [{ method: "card", amount: open.body.total }] } });
      return amountOf((await answers(s, phone, 1))[0]!);
    };
    const ca = await waSalon({ approve: [["payment_receipt", "en"], ["payment_receipt", "fr"]] });
    expect(await bill(ca, toronto(), "en")).toMatch(/CA\$5\d\d\.\d\d/);
    const fr = await bill(ca, toronto(), "fr");
    expect(fr).toMatch(new RegExp(`5\\d\\d,\\d\\d${NBSP}\\$`));
    expect(fr).not.toMatch(/₹/);
    const ind = await waSalon({ ca: false, approve: [["payment_receipt", "en"]] });
    const inr = await bill(ind, india(), "en");
    expect(inr).toMatch(/₹\d/);
    expect(inr).not.toMatch(/CA\$|\$/);
  });
});
