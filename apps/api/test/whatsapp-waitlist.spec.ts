// Phase 11: waitlist offers on WhatsApp (PLAN.md §2I "waitlist slot offers (first to tap gets it)"; review log #68).
// When a time frees up and is held for the client who has waited longest, they are told at once: on WhatsApp (opted
// in, the salon's template approved) with "Book it" / "No thanks", else by email and text. A tap from the entry's own
// number books the time (or passes it to the next client) as the desk would, and the client is answered in the chat.
// A tap on an older offer can't take a newer one. CHANNELS_MODE=fake plays Meta.
import { createHmac } from "node:crypto";
import { at, bookIn, nextWeekday, type Salon, salonIn } from "./booking-fixtures";
import { call, type Harness, openHarness } from "./support";

let h: Harness;
beforeAll(async () => {
  h = await openHarness();
});
afterAll(() => h.close());

const APP_SECRET = "fake-meta-app-secret-for-tests";
const TUESDAY = nextWeekday(2);
const q = async (sql: string, params: unknown[] = []) => (await h.owner.query(sql, params)).rows;
const book = bookIn(() => h);
let n = 0;
const phone = () => `+9194${String(Date.now() % 1_000_000).padStart(6, "0")}${String(++n % 100).padStart(2, "0")}`;
type Sent = { method: string; body: Record<string, unknown> };
type WaSalon = Salon & { wabaId: string; phoneNumberId: string };
type Entry = { id: string; status: string; offer: { startsAt: string; expiresAt: string } | null; appointment: { id: string } | null };

/** A salon with WhatsApp connected and its English waitlist offer approved by Meta. */
async function waSalon(): Promise<WaSalon> {
  const s = await salonIn(h);
  const su = (await call(h, "POST", "/dev/whatsapp/signup", { origin: null, body: {} })).body as { code: string; wabaId: string; phoneNumberId: string };
  expect((await call(h, "POST", "/whatsapp/embedded-signup", { token: s.token, body: su })).status).toBe(200);
  expect((await call(h, "POST", "/whatsapp/templates/waitlist_offer/submit?locale=en", { token: s.token })).status).toBe(200);
  expect((await call(h, "POST", "/dev/whatsapp/template-review", { origin: null, body: { wabaId: su.wabaId, name: "waitlist_offer_v1", language: "en", event: "APPROVED" } })).status).toBe(200);
  return { ...s, wabaId: su.wabaId, phoneNumberId: su.phoneNumberId };
}
async function client(s: Salon, firstName: string, body: Record<string, unknown> = {}) {
  const r = await call(h, "POST", "/clients", { token: s.token, body: { firstName, lastName: "Patel", ...body } });
  if (r.status !== 201) throw new Error(`client: ${r.status} ${JSON.stringify(r.body)}`);
  return r.body.id as string;
}
/** On the waitlist for a Cut with Asha on Tuesday afternoon (free from 12:00, so offered at once). */
async function join(s: Salon, clientId: string) {
  const r = await call(h, "POST", "/waitlist", { token: s.token, body: { clientId, serviceId: s.svc.cut, staffId: s.staff[0], dateFrom: TUESDAY, dateTo: TUESDAY, timePref: "afternoon" } });
  if (r.status !== 201) throw new Error(`join: ${r.status} ${JSON.stringify(r.body)}`);
  return r.body.id as string;
}
const get = async (s: Salon, id: string) => (await call(h, "GET", `/waitlist/${id}`, { token: s.token })).body as Entry;
/** Background work (the offer job, the webhook): wait until `ok` (5 s at most). */
async function until<T>(read: () => Promise<T>, ok: (x: T) => boolean): Promise<T> {
  let x = await read();
  for (let i = 0; i < 100 && !ok(x); i++) {
    await new Promise((r) => setTimeout(r, 50));
    x = await read();
  }
  return x;
}
type Log = { channel: string; recipient: string; body: string; status: string; payload: { template?: string; buttons?: string[] } | null };
const offers = (s: Salon, clientId: string) =>
  q("SELECT channel, recipient, body, status, payload FROM notification_log WHERE tenant_id = $1 AND client_id = $2 AND event = 'waitlist_offer' ORDER BY created_at, channel", [s.tenantId, clientId]) as Promise<Log[]>;
const sent = async (s: WaSalon) => ((await call(h, "GET", `/dev/channels?provider=whatsapp&account=${s.phoneNumberId}`)).body as { data: Sent[] }).data.filter((c) => c.method === "messages");
const hook = (s: WaSalon, value: Record<string, unknown>) => {
  const payload = JSON.stringify({ object: "whatsapp_business_account", entry: [{ id: s.wabaId, changes: [{ field: "messages", value: { messaging_product: "whatsapp", metadata: { display_phone_number: "15550000000", phone_number_id: s.phoneNumberId }, ...value } }] }] });
  return h.app.inject({ method: "POST", url: "/api/v1/hooks/whatsapp", headers: { "content-type": "application/json", "x-hub-signature-256": `sha256=${createHmac("sha256", APP_SECRET).update(payload).digest("hex")}` }, payload });
};
const tap = (s: WaSalon, from: string, payload: string, text = "Book it") =>
  hook(s, { contacts: [{ profile: { name: "Ann" }, wa_id: from.slice(1) }], messages: [{ from: from.slice(1), id: `wamid.${Math.random()}`, timestamp: String(Math.floor(Date.now() / 1000)), type: "button", button: { text, payload } }] });
/** The salon's free-text answers to `mobile`, oldest first. */
async function answers(s: WaSalon, mobile: string, count: number) {
  const read = async () => (await sent(s)).filter((c) => c.body.type === "text" && c.body.to === mobile.slice(1)).map((c) => (c.body.text as { body: string }).body).reverse();
  return until(read, (x) => x.length >= count);
}
const ms = (iso: string) => Date.parse(iso).toString(36);

describe("waitlist offers on WhatsApp", () => {
  it("the offer goes as the approved template with Book it / No thanks; Book it from the client's number books the time, once", async () => {
    const s = await waSalon();
    const tpl = (await q("SELECT category, components FROM wa_templates WHERE tenant_id = $1 AND event_key = 'waitlist_offer'", [s.tenantId]))[0] as { category: string; components: { meta: Array<{ type: string; buttons?: Array<{ type: string; text: string }> }> } };
    expect(tpl.category).toBe("utility");
    expect(tpl.components.meta.find((c) => c.type === "BUTTONS")!.buttons!.map((b) => [b.type, b.text])).toEqual([["QUICK_REPLY", "Book it"], ["QUICK_REPLY", "No thanks"]]);

    const mobile = phone();
    const ann = await client(s, "Ann", { phone: mobile, optInWhatsapp: true });
    const id = await join(s, ann);
    const e = await until(() => get(s, id), (x) => x.status === "offered");
    expect(e.offer!.startsAt).toBe(at(TUESDAY, "12:00"));
    const [m] = await until(() => offers(s, ann), (x) => x.length > 0 && x.every((l) => l.status !== "queued"));
    expect(m!.channel).toBe("whatsapp");
    expect(m!.body).toMatch(/^Hi Ann, a time has opened up for your Cut at .+: .+ at .+ with Asha\. We're holding it for you until .+\. Would you like it\?$/);
    const ref = `${id}:${ms(e.offer!.startsAt)}`;
    expect(m!.payload).toMatchObject({ template: "waitlist_offer_v1", buttons: [`wl:yes:${ref}`, `wl:no:${ref}`] });
    const msg = (await sent(s)).find((c) => c.body.to === mobile.slice(1) && (c.body.template as { name?: string } | undefined)?.name === "waitlist_offer_v1")!;
    const comps = (msg.body.template as { components: Array<{ type: string; sub_type?: string; parameters: Array<{ payload?: string }> }> }).components;
    expect(comps.filter((c) => c.type === "button").map((c) => c.parameters[0]!.payload)).toEqual([`wl:yes:${ref}`, `wl:no:${ref}`]);

    // A tap from another number does nothing.
    expect((await tap(s, phone(), `wl:yes:${ref}`)).statusCode).toBe(200);
    await new Promise((r) => setTimeout(r, 300));
    expect((await get(s, id)).status).toBe("offered");

    expect((await tap(s, mobile, `wl:yes:${ref}`)).statusCode).toBe(200);
    const booked = await until(() => get(s, id), (x) => x.status === "booked" && Boolean(x.appointment));
    const [appt] = await q("SELECT starts_at, client_id, status FROM appointments WHERE id = $1", [booked.appointment!.id]);
    expect([new Date(appt.starts_at).toISOString(), appt.client_id]).toEqual([at(TUESDAY, "12:00"), ann]);
    expect((await answers(s, mobile, 1))[0]).toMatch(/^You're booked, Ann! See you on .+ at .+ with Asha\.$/);
    const [audit] = await q("SELECT user_id, diff FROM audit_logs WHERE entity_id = $1 AND action = 'waitlist.book'", [id]);
    expect(audit.user_id).toBeNull();
    expect(audit.diff).toMatchObject({ via: "whatsapp" });
    // Tapped again (another message): already booked, nothing new.
    await tap(s, mobile, `wl:yes:${ref}`);
    expect((await answers(s, mobile, 2))[1]).toMatch(/^You've already booked this time\./);
    expect(await q("SELECT id FROM appointments WHERE tenant_id = $1 AND client_id = $2", [s.tenantId, ann])).toHaveLength(1);
  });

  it("No thanks passes the time on; a tap on the old offer can't take the next one; a time booked meanwhile puts them back to waiting", async () => {
    const s = await waSalon();
    const mobile = phone();
    const ann = await client(s, "Ann", { phone: mobile, optInWhatsapp: true });
    const id = await join(s, ann);
    const first = await until(() => get(s, id), (x) => x.status === "offered");
    const old = `${id}:${ms(first.offer!.startsAt)}`;

    expect((await tap(s, mobile, `wl:no:${old}`, "No thanks")).statusCode).toBe(200);
    expect((await answers(s, mobile, 1))[0]).toMatch(/^No problem, Ann\. You're still on our waitlist/);
    // Offered the next free time (12:00 passed on), and told of it.
    const next = await until(() => get(s, id), (x) => x.status === "offered" && x.offer!.startsAt !== first.offer!.startsAt);
    expect(next.offer!.startsAt).toBe(at(TUESDAY, "12:15"));
    await until(() => offers(s, ann), (x) => x.length === 2);

    // "Book it" on the first message: that time is gone; the new offer stays open.
    await tap(s, mobile, `wl:yes:${old}`);
    expect((await answers(s, mobile, 2))[1]).toMatch(/^Sorry, Ann, this time is no longer held for you\./);
    expect(await get(s, id)).toMatchObject({ status: "offered", offer: { startsAt: next.offer!.startsAt } });

    // The desk books 12:15 for someone else; then Ann taps Book it on the new offer.
    const other = await client(s, "Ben");
    expect((await book(s, { serviceIds: [s.svc.cut], staffId: s.staff[0], startsAt: next.offer!.startsAt, clientId: other })).status).toBe(201);
    await tap(s, mobile, `wl:yes:${id}:${ms(next.offer!.startsAt)}`);
    expect((await answers(s, mobile, 3))[2]).toMatch(/^Sorry, Ann, that time has just been booked by someone else\./);
    // Offered the next time after Ben's cut, not booked.
    const after = await until(() => get(s, id), (x) => x.status === "offered" && x.offer!.startsAt === at(TUESDAY, "12:45"));
    expect(after).toMatchObject({ status: "offered", appointment: null, offer: { startsAt: at(TUESDAY, "12:45") } });
  });

  it("not on WhatsApp: the offer goes by text (and email) with the time and how long it's held", async () => {
    const s = await salonIn(h);
    const ann = await client(s, "Ann", { phone: phone(), email: `ann.${Date.now()}@example.com` });
    const id = await join(s, ann);
    await until(() => get(s, id), (x) => x.status === "offered");
    const log = await until(() => offers(s, ann), (x) => x.length === 2);
    expect(log.map((l) => l.channel)).toEqual(["email", "sms"]);
    expect(log[1]!.body).toMatch(/^Hi Ann, a time has opened up for your Cut at .+ with Asha\. We're holding it for you until .+\. Would you like it\?$/);
  });
});
