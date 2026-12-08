// Phase 17 (review of acceptance #3 and #24, QA's service-message rule): where a client's service messages go.
// - The booking page's WhatsApp tick box: Meta's opt-in, worded with the salon's name, stored as opt_in_whatsapp and
//   recorded with those words; the online confirmation then goes by WhatsApp. It never undoes a STOP's unsubscribe.
// - After a WhatsApp STOP, or without a WhatsApp opt-in, service messages fall back by themselves: the confirmation and
//   reminders by email and text, the e-bill by email.
// - A household member without a number of their own gets their booking messages, reminders and e-bill on the
//   holder's number, by the holder's WhatsApp opt-in, in their own name; a reminder's button tapped from that number
//   is theirs. CHANNELS_MODE=fake plays Meta.
import { createHmac } from "node:crypto";
import { at, nextWeekday, type Salon, salonIn } from "./booking-fixtures";
import { call, freshIp, type Harness, openHarness, uniqueEmail } from "./support";
import { EventsService } from "../src/modules/messaging/events.service";
import { NotifyService } from "../src/modules/messaging/notify.service";

let h: Harness;
let events: EventsService;
let notify: NotifyService;
beforeAll(async () => {
  h = await openHarness();
  events = h.app.get(EventsService);
  notify = h.app.get(NotifyService);
});
afterAll(() => h.close());

const APP_SECRET = "fake-meta-app-secret-for-tests";
const TUESDAY = nextWeekday(2);
const q = async (sql: string, params: unknown[] = []) => (await h.owner.query(sql, params)).rows;
let n = 0;
/** A different Indian mobile each time (local form and E.164), never the same across runs. */
const mobile = () => {
  const d = `${String(Date.now() % 1_000_000).padStart(6, "0")}${String(++n % 100).padStart(2, "0")}`;
  return { local: `97${d}`, e164: `+9197${d}` };
};
type WaSalon = Salon & { wabaId: string; phoneNumberId: string; slug: string };

/** A salon with WhatsApp connected and these events' English templates approved by Meta. */
async function waSalon(approve: string[]): Promise<WaSalon> {
  const s = await salonIn(h);
  const su = (await call(h, "POST", "/dev/whatsapp/signup", { origin: null, body: {} })).body as { wabaId: string; phoneNumberId: string };
  expect((await call(h, "POST", "/whatsapp/embedded-signup", { token: s.token, body: su })).status).toBe(200);
  for (const event of approve) {
    expect((await call(h, "POST", `/whatsapp/templates/${event}/submit?locale=en`, { token: s.token })).status).toBe(200);
    const [tpl] = await q("SELECT name FROM wa_templates WHERE tenant_id = $1 AND event_key = $2 AND language = 'en' ORDER BY created_at DESC LIMIT 1", [s.tenantId, event]);
    expect((await call(h, "POST", "/dev/whatsapp/template-review", { origin: null, body: { wabaId: su.wabaId, name: tpl.name, language: "en", event: "APPROVED" } })).status).toBe(200);
  }
  const slug = (await q("SELECT slug FROM tenants WHERE id = $1", [s.tenantId]))[0].slug as string;
  return { ...s, ...su, slug };
}
async function client(s: Salon, body: Record<string, unknown>) {
  const r = await call(h, "POST", "/clients", { token: s.token, body: { firstName: "Maya", lastName: "Patel", ...body } });
  if (r.status !== 201) throw new Error(`client: ${r.status} ${JSON.stringify(r.body)}`);
  return r.body.id as string;
}
async function book(s: Salon, clientId: string, hhmm = "10:00") {
  const r = await call(h, "POST", "/appointments", { token: s.token, body: { serviceIds: [s.svc.cut], staffId: s.staff[0], startsAt: at(TUESDAY, hhmm), clientId } });
  if (r.status !== 201) throw new Error(`book: ${r.status} ${JSON.stringify(r.body)}`);
  return r.body.id as string;
}
/** A paid sale of one cut for this client (opened, then paid in full). */
async function paidSale(s: Salon, clientId: string) {
  const open = await call(h, "POST", "/sales", { token: s.token, body: { clientId, items: [{ type: "service", refId: s.svc.cut, staffId: s.staff[0] }] } });
  if (open.status !== 201) throw new Error(`sale: ${open.status} ${JSON.stringify(open.body)}`);
  const paid = await call(h, "POST", `/sales/${open.body.id}/payments`, { token: s.token, body: { payments: [{ method: "card", amount: open.body.total }] } });
  if (paid.status >= 300) throw new Error(`pay: ${paid.status} ${JSON.stringify(paid.body)}`);
  return open.body.id as string;
}
type Log = { event: string; channel: string; recipient: string; body: string; status: string };
const logFor = (s: Salon, where: string, id: string, event: string) =>
  q(`SELECT event, channel, recipient, body, status FROM notification_log WHERE tenant_id = $1 AND ${where} = $2 AND event = $3 ORDER BY channel::text`, [s.tenantId, id, event]) as Promise<Log[]>;
async function until<T>(f: () => Promise<T>, ok: (v: T) => boolean): Promise<T> {
  let v = await f();
  for (let i = 0; i < 100 && !ok(v); i++) {
    await new Promise((r) => setTimeout(r, 50));
    v = await f();
  }
  return v;
}
/** Meta's signed messages webhook, from a number (digits only, as Meta sends it). */
async function fromNumber(s: WaSalon, e164: string, message: Record<string, unknown>) {
  const digits = e164.slice(1);
  const value = { messaging_product: "whatsapp", metadata: { display_phone_number: "15550000000", phone_number_id: s.phoneNumberId }, contacts: [{ profile: { name: "Maya" }, wa_id: digits }], messages: [{ from: digits, id: `wamid.d2.${Math.random()}`, timestamp: String(Math.floor(Date.now() / 1000)), ...message }] };
  const payload = JSON.stringify({ object: "whatsapp_business_account", entry: [{ id: s.wabaId, changes: [{ field: "messages", value }] }] });
  const r = await h.app.inject({ method: "POST", url: "/api/v1/hooks/whatsapp", headers: { "content-type": "application/json", "x-hub-signature-256": `sha256=${createHmac("sha256", APP_SECRET).update(payload).digest("hex")}` }, payload });
  expect(r.statusCode).toBe(200);
}
/** A STOP on WhatsApp, settled: the client's WhatsApp opt-in is off and marketing is unsubscribed. */
async function stop(s: WaSalon, e164: string, clientId: string) {
  await fromNumber(s, e164, { type: "text", text: { body: "STOP" } });
  const c = await until(
    async () => (await q("SELECT opt_in_whatsapp, marketing_unsubscribed_at FROM clients WHERE id = $1", [clientId]))[0],
    (r) => r.opt_in_whatsapp === false && r.marketing_unsubscribed_at !== null,
  );
  expect(c).toMatchObject({ opt_in_whatsapp: false });
  expect(c.marketing_unsubscribed_at).not.toBeNull();
}
const publicBook = (s: WaSalon, over: Record<string, unknown>) =>
  call(h, "POST", `/public/${s.slug}/bookings`, {
    origin: null,
    ip: freshIp(),
    body: { serviceIds: [s.svc.cut], staffId: s.staff[0], startsAt: at(TUESDAY, "11:00"), firstName: "Ann", lastName: "Rao", ...over },
  });

describe("the booking page's WhatsApp tick box (review of acceptance #3)", () => {
  it("a new client who ticks it is opted in with the salon's words on record, and the confirmation goes by WhatsApp; without it, by text", async () => {
    const s = await waSalon(["booking_confirmed"]);
    const salon = (await q("SELECT name FROM tenants WHERE id = $1", [s.tenantId]))[0].name as string;
    const yes = mobile();
    const r = await publicBook(s, { phone: yes.local, optInWhatsapp: true });
    expect(r.status).toBe(201);
    const [c] = await q("SELECT id, opt_in_whatsapp, opt_in_marketing FROM clients WHERE tenant_id = $1 AND phone_e164 = $2", [s.tenantId, yes.e164]);
    expect(c).toMatchObject({ opt_in_whatsapp: true, opt_in_marketing: false });
    const [rec] = await q("SELECT source, wording, granted FROM marketing_consents WHERE client_id = $1 AND channel = 'whatsapp'", [c.id]);
    expect(rec).toMatchObject({ source: "booking_page", granted: true });
    expect(rec.wording).toBe(`Booking page tick box: "Send me booking messages from ${salon} on WhatsApp"`);
    const wa = await until(() => logFor(s, "client_id", c.id, "booking_confirmed"), (l) => l.length > 0);
    expect(wa.map((l) => [l.channel, l.recipient])).toEqual([["whatsapp", yes.e164]]);

    const no = mobile();
    expect((await publicBook(s, { phone: no.local, startsAt: at(TUESDAY, "12:00") })).status).toBe(201);
    const [c2] = await q("SELECT id, opt_in_whatsapp FROM clients WHERE tenant_id = $1 AND phone_e164 = $2", [s.tenantId, no.e164]);
    expect(c2.opt_in_whatsapp).toBe(false);
    const sms = await until(() => logFor(s, "client_id", c2.id, "booking_confirmed"), (l) => l.length > 0);
    expect(sms.map((l) => [l.channel, l.recipient])).toEqual([["sms", no.e164]]);
  });

  it("after a STOP, ticking it again allows booking messages on WhatsApp but never undoes the marketing unsubscribe", async () => {
    const s = await waSalon(["booking_confirmed"]);
    const p = mobile();
    const id = await client(s, { phone: p.e164, optInWhatsapp: true, optInMarketing: true });
    await stop(s, p.e164, id);
    expect((await publicBook(s, { phone: p.local, optInWhatsapp: true })).status).toBe(201);
    const [c] = await q("SELECT opt_in_whatsapp, opt_in_marketing, marketing_unsubscribed_at FROM clients WHERE id = $1", [id]);
    expect(c.opt_in_whatsapp).toBe(true);
    expect(c.opt_in_marketing).toBe(false);
    expect(c.marketing_unsubscribed_at).not.toBeNull();
  });
});

describe("service messages fall back when WhatsApp can't be used (QA, Phase 17)", () => {
  it("after a WhatsApp STOP: the confirmation and the reminder go by email and text, the e-bill by email; nothing by WhatsApp", async () => {
    const s = await waSalon(["booking_confirmed", "reminder_24h", "payment_receipt"]);
    const p = mobile();
    const email = uniqueEmail("stopped");
    const id = await client(s, { phone: p.e164, email, optInWhatsapp: true });
    // Before the STOP: WhatsApp.
    const before = await book(s, id, "10:00");
    expect((await until(() => logFor(s, "appointment_id", before, "booking_confirmed"), (l) => l.length >= 2)).map((l) => l.channel)).toEqual(["email", "whatsapp"]);
    await stop(s, p.e164, id);

    const appt = await book(s, id, "12:00");
    const conf = await until(() => logFor(s, "appointment_id", appt, "booking_confirmed"), (l) => l.length >= 2);
    expect(conf.map((l) => [l.channel, l.recipient])).toEqual([
      ["email", email],
      ["sms", p.e164],
    ]);
    // The reminder a day before, from the scan.
    const now = Date.now();
    await q("UPDATE appointments SET starts_at = $2, ends_at = $3 WHERE id = $1", [appt, new Date(now + 24 * 3_600_000), new Date(now + 24 * 3_600_000 + 1_800_000)]);
    await events.scan(now);
    expect((await logFor(s, "appointment_id", appt, "reminder_24h")).map((l) => l.channel)).toEqual(["email", "sms"]);

    const sale = await paidSale(s, id);
    const bill = await until(() => q("SELECT channel, recipient FROM notification_log WHERE tenant_id = $1 AND dedupe_key LIKE $2", [s.tenantId, `payment_receipt:${sale}:%`]), (l) => l.length > 0);
    expect(bill).toEqual([{ channel: "email", recipient: email }]);
  });

  it("a client who never opted in to WhatsApp gets the e-bill by email at once; one with no email gets none (the till's buttons stay)", async () => {
    const s = await waSalon(["payment_receipt"]);
    const email = uniqueEmail("nooptin");
    const withEmail = await client(s, { phone: mobile().e164, email });
    const without = await client(s, { phone: mobile().e164 });
    const a = await paidSale(s, withEmail);
    const b = await paidSale(s, without);
    const bill = await until(() => q("SELECT channel, recipient FROM notification_log WHERE tenant_id = $1 AND dedupe_key LIKE $2", [s.tenantId, `payment_receipt:${a}:%`]), (l) => l.length > 0);
    expect(bill).toEqual([{ channel: "email", recipient: email }]);
    await new Promise((r) => setTimeout(r, 200));
    expect(await q("SELECT 1 FROM notification_log WHERE tenant_id = $1 AND dedupe_key LIKE $2", [s.tenantId, `payment_receipt:${b}:%`])).toEqual([]);
    // Sent once: paying again (nothing left to pay) or a second hook never sends a second email.
    for (const r of await q("SELECT id FROM notification_log WHERE tenant_id = $1 AND status = 'queued'", [s.tenantId])) await notify.attempt(s.tenantId, r.id);
    expect((await call(h, "GET", `/dev/mail?to=${encodeURIComponent(email)}`, { origin: null })).body.data).toHaveLength(1);
  });
});

describe("household members get their service messages on the holder's number (review of acceptance #24)", () => {
  it("confirmation, reminder and e-bill go to the holder's WhatsApp in the member's name; the member's reminder button works from that number", async () => {
    const s = await waSalon(["booking_confirmed", "reminder_24h", "payment_receipt"]);
    const p = mobile();
    const holder = await client(s, { firstName: "Priya", phone: p.e164, optInWhatsapp: true });
    const added = await call(h, "POST", `/clients/${holder}/household`, { token: s.token, body: { firstName: "Rohan" } });
    expect(added.status).toBe(201);
    const member = added.body.added as string;
    expect((await q("SELECT phone_e164 FROM clients WHERE id = $1", [member]))[0].phone_e164).toBeNull();

    const appt = await book(s, member, "10:00");
    const conf = await until(() => logFor(s, "appointment_id", appt, "booking_confirmed"), (l) => l.length > 0);
    expect(conf.map((l) => [l.channel, l.recipient])).toEqual([["whatsapp", p.e164]]);
    expect(conf[0]!.body).toMatch(/^Hi Rohan,/);
    expect((await q("SELECT client_id FROM notification_log WHERE tenant_id = $1 AND appointment_id = $2", [s.tenantId, appt]))[0].client_id).toBe(member);

    const now = Date.now();
    await q("UPDATE appointments SET starts_at = $2, ends_at = $3 WHERE id = $1", [appt, new Date(now + 24 * 3_600_000), new Date(now + 24 * 3_600_000 + 1_800_000)]);
    await events.scan(now);
    const rem = await logFor(s, "appointment_id", appt, "reminder_24h");
    expect(rem.map((l) => [l.channel, l.recipient])).toEqual([["whatsapp", p.e164]]);
    expect(rem[0]!.body).toContain("Rohan");

    // The reminder's Confirm, tapped on the holder's phone: it is the member's booking, answered on that number.
    await fromNumber(s, p.e164, { type: "button", button: { text: "Confirm", payload: `appt:confirm:${appt}` } });
    const audit = await until(() => q("SELECT 1 FROM audit_logs WHERE tenant_id = $1 AND entity_id = $2 AND action = 'appointment.client_confirmed'", [s.tenantId, appt]), (r) => r.length > 0);
    expect(audit).toHaveLength(1);

    const sale = await paidSale(s, member);
    const bill = await until(() => q("SELECT channel, recipient, client_id FROM notification_log WHERE tenant_id = $1 AND dedupe_key LIKE $2", [s.tenantId, `payment_receipt:${sale}:%`]), (l) => l.length > 0);
    expect(bill).toEqual([{ channel: "whatsapp", recipient: p.e164, client_id: member }]);
  });

  it("the holder never opted in to WhatsApp: the member's confirmation is a text to the holder's number, in the member's name", async () => {
    const s = await salonIn(h);
    const p = mobile();
    const holder = await client(s, { firstName: "Priya", phone: p.e164 });
    const member = (await call(h, "POST", `/clients/${holder}/household`, { token: s.token, body: { firstName: "Rohan" } })).body.added as string;
    const appt = await book(s, member, "10:00");
    const conf = await until(() => logFor(s, "appointment_id", appt, "booking_confirmed"), (l) => l.length > 0);
    expect(conf.map((l) => [l.channel, l.recipient])).toEqual([["sms", p.e164]]);
    expect(conf[0]!.body).toMatch(/^Hi Rohan,/);
  });
});
