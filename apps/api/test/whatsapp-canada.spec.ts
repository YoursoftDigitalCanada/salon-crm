// Phase 17: WhatsApp for a Canadian salon, end to end (PLAN.md Phase 17 row, review log #79). Meta's `from` / wa_id is
// the number without "+": a Canadian client saved as +1 416 … is still matched by it (the Inbox, a reminder's buttons,
// STOP); "ARRÊT" opts out of WhatsApp marketing under CASL and is answered in French, without the AI joining in, and the
// next WhatsApp campaign skips that client; "Bonjour" from a number that isn't a client yet gets the French menu, with
// prices in Canadian dollars written as in Quebec ("500,00 $"); the e-bill's French template carries the amount so, never ₹. CHANNELS_MODE=fake plays Meta.
import { createHmac } from "node:crypto";
import { greetingLocale } from "@salon/domain";
import { nextWeekday, type Salon, salonIn } from "./booking-fixtures";
import { call, type Harness, openHarness } from "./support";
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
let n = 0;
/** A Toronto number: saved as +1 416 …, sent by Meta as "1416…". */
const torontoLocal = () => {
  const d = `${String(Date.now() % 10_000).padStart(4, "0")}${String(++n % 100).padStart(2, "0")}`;
  return { local: `+14162${d}`, e164: `+14162${d}` };
};
type WaSalon = Salon & { wabaId: string; phoneNumberId: string };
type Sent = { method: string; body: any }; // eslint-disable-line @typescript-eslint/no-explicit-any -- Meta request bodies are checked field by field

/** A salon in Toronto (CA, CAD, English) with WhatsApp connected; `approve`: event templates Meta approved, per locale. */
async function caSalon(approve: Array<[string, string]> = [], ai = false): Promise<WaSalon> {
  const s = await salonIn(h, { timezone: "America/Toronto" });
  await q("UPDATE tenants SET country = 'CA', currency = 'CAD', locale = 'en' WHERE id = $1", [s.tenantId]);
  const su = (await call(h, "POST", "/dev/whatsapp/signup", { origin: null, body: {} })).body as { code: string; wabaId: string; phoneNumberId: string };
  expect((await call(h, "POST", "/whatsapp/embedded-signup", { token: s.token, body: su })).status).toBe(200);
  for (const [event, locale] of approve) {
    expect((await call(h, "POST", `/whatsapp/templates/${event}/submit?locale=${locale}`, { token: s.token })).status).toBe(200);
    const [tpl] = await q("SELECT name FROM wa_templates WHERE tenant_id = $1 AND event_key = $2 AND language = $3 ORDER BY created_at DESC LIMIT 1", [s.tenantId, event, locale]);
    expect((await call(h, "POST", "/dev/whatsapp/template-review", { origin: null, body: { wabaId: su.wabaId, name: tpl.name, language: locale, event: "APPROVED" } })).status).toBe(200);
  }
  if (ai) expect((await call(h, "PUT", "/whatsapp/ai", { token: s.token, body: { enabled: true } })).body).toMatchObject({ enabled: true });
  return { ...s, wabaId: su.wabaId, phoneNumberId: su.phoneNumberId };
}
const hook = (payload: string) =>
  h.app.inject({ method: "POST", url: "/api/v1/hooks/whatsapp", headers: { "content-type": "application/json", "x-hub-signature-256": `sha256=${createHmac("sha256", APP_SECRET).update(payload).digest("hex")}` }, payload });
/** A message as Meta sends it: `from` and wa_id are the number's digits, "1416…", no "+". */
async function write(s: WaSalon, e164: string, message: Record<string, unknown>) {
  const digits = e164.slice(1);
  const value = { messaging_product: "whatsapp", metadata: { display_phone_number: "14165550000", phone_number_id: s.phoneNumberId }, contacts: [{ profile: { name: "Chloé" }, wa_id: digits }], messages: [{ from: digits, id: `wamid.ca.${Math.random()}`, timestamp: String(Math.floor(Date.now() / 1000)), ...message }] };
  expect((await hook(JSON.stringify({ object: "whatsapp_business_account", entry: [{ id: s.wabaId, changes: [{ field: "messages", value }] }] }))).statusCode).toBe(200);
}
const text = (body: string) => ({ type: "text", text: { body } });
const sentTo = async (s: WaSalon, e164: string) =>
  ((await call(h, "GET", `/dev/channels?provider=whatsapp&account=${s.phoneNumberId}`)).body as { data: Sent[] }).data.filter((c) => c.method === "messages" && c.body.to === e164.slice(1)).reverse();
async function answers(s: WaSalon, e164: string, count: number) {
  for (let i = 0; i < 100; i++) {
    for (const r of await q("SELECT id FROM notification_log WHERE tenant_id = $1 AND channel = 'whatsapp' AND status = 'queued'", [s.tenantId])) await notify.attempt(s.tenantId, r.id);
    const m = await sentTo(s, e164);
    if (m.length >= count) return m;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`expected ${count} WhatsApp answers to ${e164}, got ${(await sentTo(s, e164)).length}`);
}
async function client(s: Salon, body: Record<string, unknown>) {
  const r = await call(h, "POST", "/clients", { token: s.token, body: { firstName: "Chloé", lastName: "Tremblay", ...body } });
  if (r.status !== 201) throw new Error(`client: ${r.status} ${JSON.stringify(r.body)}`);
  return r.body.id as string;
}

describe("WhatsApp for a Canadian salon (review log #79)", () => {
  it("a +1 client is matched by Meta's '1416…' everywhere: the Inbox and a reminder's Confirm", async () => {
    const s = await caSalon();
    const p = torontoLocal();
    const id = await client(s, { phone: p.local, locale: "fr" });
    expect((await q("SELECT phone_e164 FROM clients WHERE id = $1", [id]))[0].phone_e164).toBe(p.e164);

    await write(s, p.e164, text("Est-ce que je peux venir à 16 h ?"));
    const conv = ((await call(h, "GET", "/inbox?channel=whatsapp&status=all", { token: s.token })).body.data as Array<{ address: string; client: { id: string } | null }>)[0]!;
    expect(conv).toMatchObject({ address: p.e164, client: { id } });

    const day = nextWeekday(3);
    const appt = await call(h, "POST", "/appointments", { token: s.token, body: { serviceIds: [s.svc.cut], staffId: s.staff[0], startsAt: `${day}T15:00:00.000Z`, clientId: id } });
    expect(appt.status).toBe(201);
    await write(s, p.e164, { type: "button", button: { text: "Confirmer", payload: `appt:confirm:${appt.body.id}` } });
    for (let i = 0; i < 100 && !(await q("SELECT 1 FROM audit_logs WHERE entity_id = $1 AND action = 'appointment.client_confirmed'", [appt.body.id])).length; i++) await new Promise((r) => setTimeout(r, 50));
    expect(await q("SELECT diff FROM audit_logs WHERE entity_id = $1 AND action = 'appointment.client_confirmed'", [appt.body.id])).toEqual([{ diff: { via: "whatsapp" } }]);
    // Answered in the client's French.
    const [reply] = await answers(s, p.e164, 1);
    expect(reply!.body.text.body).toMatch(/^Merci, Chloé ! À /);
  });

  it("ARRÊT on WhatsApp opts out (CASL), is answered in French without the AI, and the next WhatsApp campaign skips the client", async () => {
    const s = await caSalon([], true);
    const [a, b] = [torontoLocal(), torontoLocal()];
    const quits = await client(s, { phone: a.local, optInWhatsapp: true, optInMarketing: true });
    const stays = await client(s, { firstName: "Liam", phone: b.local, optInWhatsapp: true, optInMarketing: true }); // QA B: WhatsApp marketing needs marketing consent too
    await write(s, a.e164, text("ARRÊT"));
    expect((await q("SELECT opt_in_marketing, opt_in_whatsapp, marketing_unsubscribed_at IS NOT NULL AS unsub FROM clients WHERE id = $1", [quits]))[0]).toEqual({ opt_in_marketing: false, opt_in_whatsapp: false, unsub: true });
    const [answer] = await answers(s, a.e164, 1);
    expect(answer!.body.text.body).toMatch(/^Vous ne recevrez plus d'offres de .+\. Envoyez START/);
    // The AI (on for this salon) doesn't answer a STOP word: only the keyword answer is in the chat.
    await new Promise((r) => setTimeout(r, 300));
    expect(await q("SELECT body FROM messages m JOIN conversations c ON c.id = m.conversation_id WHERE c.tenant_id = $1 AND m.direction = 'outbound' AND m.bot", [s.tenantId])).toEqual([]);
    expect(await sentTo(s, a.e164)).toHaveLength(1);

    // A WhatsApp campaign: only the client who still consents.
    const camp = await call(h, "POST", "/campaigns", { token: s.token, body: { name: "Promo d'hiver", channel: "whatsapp", body: "Hi {{first_name}}, colour is 20% off this week at {{salon}}. Reply to book!" } });
    expect(camp.status).toBe(201);
    const aud = await call(h, "GET", "/campaigns/audience?channel=whatsapp", { token: s.token });
    expect(aud.body).toMatchObject({ total: 2, reachable: 2, consenting: 1 });
    const r = await call(h, "POST", `/campaigns/${camp.body.id}/whatsapp`, { token: s.token });
    expect((await call(h, "POST", "/dev/whatsapp/template-review", { origin: null, body: { wabaId: s.wabaId, name: r.body.whatsapp.name, language: "en", event: "APPROVED" } })).status).toBe(200);
    expect((await call(h, "POST", `/campaigns/${camp.body.id}/send`, { token: s.token, body: {} })).status).toBe(200);
    for (let i = 0; i < 100 && !(await q("SELECT 1 FROM campaign_recipients WHERE campaign_id = $1", [camp.body.id])).length; i++) await new Promise((r) => setTimeout(r, 50));
    expect((await q("SELECT client_id FROM campaign_recipients WHERE campaign_id = $1", [camp.body.id])).map((x) => x.client_id)).toEqual([stays]);
  });

  it('"Bonjour" from a number that isn\'t a client gets the French menu, and its prices are in Canadian dollars as Quebec writes them', async () => {
    const s = await caSalon();
    const p = torontoLocal();
    await write(s, p.e164, text("Bonjour !"));
    const [menu] = await answers(s, p.e164, 1);
    expect(menu!.body.interactive.body.text).toMatch(/^Bonjour ! Bienvenue chez /);
    await write(s, p.e164, { type: "interactive", interactive: { type: "list_reply", list_reply: { id: "menu:prices", title: "Tarifs" } } });
    const prices = (await answers(s, p.e164, 2))[1]!.body.text.body as string;
    // fr-CA money (Phase 17 owner's decision): "500,00 $", with a no-break space before the sign.
    expect(prices).toMatch(/Cut: 500,00\u00a0\$ /);
    expect(prices).not.toMatch(/CA\$/);
    expect(prices).not.toMatch(/₹|INR|Rs\.?\s?\d/);
    // "Hi" keeps the salon's English.
    const other = torontoLocal();
    await write(s, other.e164, text("Hi"));
    expect((await answers(s, other.e164, 1))[0]!.body.interactive.body.text).not.toMatch(/^Bonjour/);
    expect([greetingLocale("Bonjour"), greetingLocale("salut!"), greetingLocale("Namaste 🙏"), greetingLocale("Hi"), greetingLocale("menu")]).toEqual(["fr", "fr", "hi", null, null]);
  });

  it("the e-bill goes as the approved French template with the amount in fr-CA dollars (\"565,00 $\"), never ₹", async () => {
    const s = await caSalon([["payment_receipt", "fr"]]);
    const p = torontoLocal();
    const id = await client(s, { phone: p.local, locale: "fr", optInWhatsapp: true });
    const open = await call(h, "POST", "/sales", { token: s.token, body: { clientId: id, items: [{ type: "service", refId: s.svc.cut, staffId: s.staff[0] }] } });
    const paid = await call(h, "POST", "/sales", { token: s.token, body: { clientId: id, items: [{ type: "service", refId: s.svc.cut, staffId: s.staff[0] }], payments: [{ method: "card", amount: open.body.total as string }] } });
    expect(paid.status).toBe(201);
    const [msg] = await answers(s, p.e164, 1);
    expect(msg!.body).toMatchObject({ type: "template", template: { language: { code: "fr" } } });
    const params = (msg!.body.template.components as Array<{ type: string; parameters: Array<{ type: string; text?: string }> }>).find((c) => c.type === "body")!.parameters.map((x) => x.text);
    expect(params.some((t) => /^\d[\d\u00a0]*,\d{2}\u00a0\$$/.test(t ?? ""))).toBe(true);
    expect(params.some((t) => /CA\$/.test(t ?? ""))).toBe(false);
    const [log] = await q("SELECT body FROM notification_log WHERE tenant_id = $1 AND client_id = $2 AND event = 'payment_receipt' AND channel = 'whatsapp'", [s.tenantId, id]);
    expect(log.body).toMatch(/^Bonjour Chloé, merci de votre visite chez .+\. Votre reçu .+ s'élève à \d[\d\u00a0]*,\d{2}\u00a0\$/);
    expect(log.body).not.toMatch(/₹|INR/);
  });
});
