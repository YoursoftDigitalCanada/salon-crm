// Phase 11: booking messages and reminders by WhatsApp (PLAN.md review log #56). A client who said yes to WhatsApp
// (Meta requires their opt-in) gets the salon's approved template instead of a text; reminders carry Confirm /
// Reschedule / Cancel buttons. Meta's statuses move the message log; a tap is answered in the chat, with the booking
// page's own rules for cancelling and moving. CHANNELS_MODE=fake plays Meta.
import { createHmac } from "node:crypto";
import { at, nextWeekday, type Salon, salonIn } from "./booking-fixtures";
import { call, type Harness, openHarness } from "./support";
import { EventsService } from "../src/modules/messaging/events.service";

let h: Harness;
let events: EventsService;
beforeAll(async () => {
  h = await openHarness();
  events = h.app.get(EventsService);
});
afterAll(() => h.close());

const APP_SECRET = "fake-meta-app-secret-for-tests";
const TUESDAY = nextWeekday(2);
const q = async (sql: string, params: unknown[] = []) => (await h.owner.query(sql, params)).rows;
let n = 0;
const phone = () => `+9197${String(Date.now() % 1_000_000).padStart(6, "0")}${String(++n % 100).padStart(2, "0")}`;
type Sent = { method: string; account: string; body: Record<string, unknown> };
type WaSalon = Salon & { wabaId: string; phoneNumberId: string };
type Log = { id: string; event: string; channel: string; recipient: string; body: string; status: string; error: string | null; payload: Record<string, unknown> | null };

const logOf = (s: Salon, appointmentId: string) =>
  q("SELECT id, event, channel, recipient, body, status, error, payload FROM notification_log WHERE tenant_id = $1 AND appointment_id = $2 ORDER BY created_at, channel", [s.tenantId, appointmentId]) as Promise<Log[]>;
async function settled(s: Salon, appointmentId: string) {
  for (let i = 0; i < 100 && (await logOf(s, appointmentId)).some((l) => l.status === "queued"); i++) await new Promise((r) => setTimeout(r, 50));
  return logOf(s, appointmentId);
}
const sent = async (s: WaSalon) => ((await call(h, "GET", `/dev/channels?provider=whatsapp&account=${s.phoneNumberId}`)).body as { data: Sent[] }).data.filter((c) => c.method === "messages").reverse();
const hook = (payload: string) =>
  h.app.inject({
    method: "POST",
    url: "/api/v1/hooks/whatsapp",
    headers: { "content-type": "application/json", "x-hub-signature-256": `sha256=${createHmac("sha256", APP_SECRET).update(payload).digest("hex")}` },
    payload,
  });
const wrap = (s: WaSalon, value: Record<string, unknown>) =>
  JSON.stringify({ object: "whatsapp_business_account", entry: [{ id: s.wabaId, changes: [{ field: "messages", value: { messaging_product: "whatsapp", metadata: { display_phone_number: "15550000000", phone_number_id: s.phoneNumberId }, ...value } }] }] });
const tap = (s: WaSalon, from: string, payload: string, id = `wamid.${Math.random()}`) =>
  hook(wrap(s, { contacts: [{ profile: { name: "Maya" }, wa_id: from.slice(1) }], messages: [{ from: from.slice(1), id, timestamp: String(Math.floor(Date.now() / 1000)), type: "button", button: { text: "Tap", payload } }] }));
const status = (s: WaSalon, wamid: string, st: string, errors?: unknown[]) =>
  hook(wrap(s, { statuses: [{ id: wamid, status: st, timestamp: String(Math.floor(Date.now() / 1000)), recipient_id: "1", ...(errors ? { errors } : {}) }] }));

/** A salon with WhatsApp connected and its English templates for these events approved by Meta. */
async function waSalon(approve: string[] = ["booking_confirmed", "reminder_24h"]): Promise<WaSalon> {
  const s = await salonIn(h);
  const su = (await call(h, "POST", "/dev/whatsapp/signup", { origin: null, body: {} })).body as { code: string; wabaId: string; phoneNumberId: string };
  expect((await call(h, "POST", "/whatsapp/embedded-signup", { token: s.token, body: su })).status).toBe(200);
  for (const e of approve) {
    expect((await call(h, "POST", `/whatsapp/templates/${e}/submit?locale=en`, { token: s.token })).status).toBe(200);
    expect((await call(h, "POST", "/dev/whatsapp/template-review", { origin: null, body: { wabaId: su.wabaId, name: `${e}_v1`, language: "en", event: "APPROVED" } })).status).toBe(200);
  }
  return { ...s, wabaId: su.wabaId, phoneNumberId: su.phoneNumberId };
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
/** Moves a booking to start `ms` from now. */
const place = (id: string, ms: number) => q("UPDATE appointments SET starts_at = $2, ends_at = $3 WHERE id = $1", [id, new Date(Date.now() + ms), new Date(Date.now() + ms + 1_800_000)]);
async function reminded(s: WaSalon, mobile: string, inMs = 24 * 3_600_000, slot = at(TUESDAY, "10:00")) {
  const id = await book(s, await client(s, { phone: mobile, optInWhatsapp: true }), slot);
  await place(id, inMs);
  await events.scan(Date.now());
  await settled(s, id);
  return id;
}
/** The salon's free-text answers to `mobile`, newest last. */
const answers = async (s: WaSalon, mobile: string) => (await sent(s)).filter((c) => c.body.type === "text" && c.body.to === mobile.slice(1)).map((c) => (c.body.text as { body: string }).body);

describe("WhatsApp booking messages and reminders", () => {
  it("go by the approved template to a client who opted in; a text otherwise", async () => {
    const s = await waSalon();
    const mobile = phone();
    const id = await book(s, await client(s, { phone: mobile, optInWhatsapp: true }));
    let log = await settled(s, id);
    expect(log.map((l) => [l.event, l.channel, l.recipient, l.status])).toEqual([["booking_confirmed", "whatsapp", mobile, "sent"]]);
    expect(log[0]!.body).toMatch(/^Hi Maya, your appointment at .+ is confirmed: Cut with Asha on \w+day, \d+ \w+ at 10:00/);
    expect(log[0]!.payload).toMatchObject({ template: "booking_confirmed_v1", language: "en", buttons: [] });
    const msg = (await sent(s)).at(-1)!;
    expect(msg.body).toMatchObject({ messaging_product: "whatsapp", to: mobile.slice(1), type: "template" });
    const tpl = msg.body.template as { name: string; language: unknown; components: Array<{ type: string; parameters: Array<{ text: string }> }> };
    expect(tpl.name).toBe("booking_confirmed_v1");
    expect(tpl.language).toEqual({ code: "en", policy: "deterministic" });
    expect(tpl.components).toHaveLength(1);
    expect(tpl.components[0]!.parameters.map((p) => p.text)).toEqual((log[0]!.payload as { params: string[] }).params);
    expect(tpl.components[0]!.parameters[0]!.text).toBe("Maya");

    // A move: no approved template for it yet, so a text.
    expect((await call(h, "PATCH", `/appointments/${id}/move`, { token: s.token, body: { startsAt: at(TUESDAY, "11:00") } })).status).toBe(200);
    log = await settled(s, id);
    expect(log.find((l) => l.event === "booking_rescheduled")!.channel).toBe("sms");

    // No opt-in: a text, though the template is approved.
    const other = await book(s, await client(s, { phone: phone() }), at(TUESDAY, "15:00"));
    expect((await logOf(s, other)).map((l) => l.channel)).toEqual(["sms"]);

    // The reminder carries the three buttons, each with the booking in its payload.
    const r = await reminded(s, phone());
    const rem = (await logOf(s, r)).find((l) => l.event === "reminder_24h")!;
    expect([rem.channel, rem.status]).toEqual(["whatsapp", "sent"]);
    expect((rem.payload as { buttons: string[] }).buttons).toEqual([`appt:confirm:${r}`, `appt:reschedule:${r}`, `appt:cancel:${r}`]);
    const comps = ((await sent(s)).at(-1)!.body.template as { components: Array<Record<string, unknown>> }).components;
    expect(comps.slice(1)).toEqual(
      ["confirm", "reschedule", "cancel"].map((a, i) => ({ type: "button", sub_type: "quick_reply", index: String(i), parameters: [{ type: "payload", payload: `appt:${a}:${r}` }] })),
    );
  });

  it("follows Meta's statuses: delivered, read, never back; failed with Meta's reason", async () => {
    const s = await waSalon();
    const id = await book(s, await client(s, { phone: phone(), optInWhatsapp: true }));
    await settled(s, id);
    const wamid = (await q("SELECT provider_id FROM notification_log WHERE appointment_id = $1", [id]))[0].provider_id as string;
    expect(wamid).toMatch(/^wamid\./);
    const st = async () => (await logOf(s, id))[0]!;
    expect((await status(s, wamid, "delivered")).json()).toEqual({ ok: true, routed: 1 });
    expect((await st()).status).toBe("delivered");
    await status(s, wamid, "read");
    await status(s, wamid, "delivered"); // late, out of order
    expect((await st()).status).toBe("read");
    // Another salon's number can't touch it.
    const other = await waSalon([]);
    await status(other, wamid, "failed", [{ code: 131026, title: "Message undeliverable" }]);
    expect((await st()).status).toBe("read");

    const id2 = await book(s, await client(s, { phone: phone(), optInWhatsapp: true }), at(TUESDAY, "16:00"));
    await settled(s, id2);
    const w2 = (await q("SELECT provider_id FROM notification_log WHERE appointment_id = $1", [id2]))[0].provider_id as string;
    await status(s, w2, "failed", [{ code: 131026, title: "Message undeliverable" }]);
    expect((await logOf(s, id2))[0]).toMatchObject({ status: "failed", error: "Message undeliverable (WhatsApp 131026)" });
  });

  it("Confirm is noted and thanked once; only the booking's own client counts", async () => {
    const s = await waSalon();
    const mobile = phone();
    const id = await reminded(s, mobile);
    const wamid = "wamid.tap-confirm-" + id;
    expect((await tap(s, mobile, `appt:confirm:${id}`, wamid)).statusCode).toBe(200);
    await tap(s, mobile, `appt:confirm:${id}`, wamid); // Meta sends it again
    await settled(s, id);
    expect(await answers(s, mobile)).toEqual([expect.stringMatching(/^Thank you, Maya! See you on \w+day, \d+ \w+ at \d/)]);
    const audit = await q("SELECT action, diff FROM audit_logs WHERE tenant_id = $1 AND entity_id = $2 AND action = 'appointment.client_confirmed'", [s.tenantId, id]);
    expect(audit).toEqual([{ action: "appointment.client_confirmed", diff: { via: "whatsapp" } }]);
    expect((await logOf(s, id)).filter((l) => l.event === "whatsapp_reply")).toHaveLength(1);

    // Someone else's number, or a booking of another salon: ignored.
    const stranger = phone();
    await tap(s, stranger, `appt:cancel:${id}`);
    const elsewhere = await waSalon([]);
    await tap(elsewhere, mobile, `appt:cancel:${id}`);
    expect((await q("SELECT status FROM appointments WHERE id = $1", [id]))[0].status).toBe("confirmed");
    expect(await answers(s, stranger)).toEqual([]);
  });

  it("Reschedule answers with a signed link to the booking page; Cancel cancels within the salon's window", async () => {
    const s = await waSalon();
    const mobile = phone();
    const id = await reminded(s, mobile);
    await tap(s, mobile, `appt:reschedule:${id}`);
    await settled(s, id);
    const text = (await answers(s, mobile)).at(-1)!;
    const link = /^Pick a new time here: (\S+)$/.exec(text)![1]!;
    const u = new URL(link);
    const [, , ref] = u.pathname.split("/");
    const token = u.searchParams.get("token")!;
    expect(token).toMatch(/^wa_[0-9a-f]{32}_[0-9a-z]{7}_[A-Za-z0-9_-]{43}$/);
    const view = await call(h, "GET", `/public/bookings/${ref}?token=${token}`, { origin: null });
    expect(view.status).toBe(200);
    expect(view.body).toMatchObject({ ref, canReschedule: true, canCancel: true });
    // Tampered, or for another booking: the same 404.
    const bad = token.slice(0, -1) + (token.endsWith("A") ? "B" : "A");
    expect((await call(h, "GET", `/public/bookings/${ref}?token=${bad}`, { origin: null })).status).toBe(404);
    const other = await reminded(s, phone(), 26 * 3_600_000, at(TUESDAY, "13:00"));
    const otherRef = (await q("SELECT ref_code FROM appointments WHERE id = $1", [other]))[0].ref_code as string;
    expect((await call(h, "GET", `/public/bookings/${otherRef}?token=${token}`, { origin: null })).status).toBe(404);

    await tap(s, mobile, `appt:cancel:${id}`);
    await settled(s, id);
    expect((await q("SELECT status FROM appointments WHERE id = $1", [id]))[0].status).toBe("cancelled");
    expect((await answers(s, mobile)).at(-1)).toMatch(/^Your appointment on .+ is cancelled\./);
    await tap(s, mobile, `appt:cancel:${id}`);
    await settled(s, id);
    expect((await answers(s, mobile)).at(-1)).toBe("This appointment is already cancelled.");
    // The signed link stops at the visit's start, like the booking.
    expect((await call(h, "GET", `/public/bookings/${ref}?token=${token}`, { origin: null })).body).toMatchObject({ status: "cancelled", canCancel: false });
  });

  it("too late by the salon's window: nothing changes, the client is asked to call", async () => {
    const s = await waSalon();
    const mobile = phone();
    const id = await reminded(s, mobile, 2 * 3_600_000); // the default windows close 4 hours before
    await tap(s, mobile, `appt:cancel:${id}`);
    await tap(s, mobile, `appt:reschedule:${id}`);
    await settled(s, id);
    expect((await q("SELECT status FROM appointments WHERE id = $1", [id]))[0].status).toBe("confirmed");
    const [a, b] = (await answers(s, mobile)).slice(-2);
    expect(a).toMatch(/^It's too late to cancel by message\. Please call /);
    expect(b).toMatch(/^It's too late to change this appointment by message\. Please call /);
  });
});
