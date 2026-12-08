// Phase 11: feedback → reviews on WhatsApp (PLAN.md §2I "after completed + 2h, a rating message (1–5 buttons) →
// reviews; ≥4 → Google review link; ≤2 → task for manager + owner alert"; review log #64). The review request goes on
// the client's chat channel as well as by email: WhatsApp's approved template with five rating buttons for a client who
// opted in, a text with the review link otherwise. A tap from the visit's own number rates it; the client is answered
// in the chat. CHANNELS_MODE=fake plays Meta.
import { createHmac } from "node:crypto";
import { ReviewsService } from "../src/modules/reviews/reviews.service";
import { at, nextWeekday, type Salon, salonIn } from "./booking-fixtures";
import { call, type Harness, lastMail, openHarness, uniqueEmail } from "./support";

let h: Harness;
beforeAll(async () => {
  h = await openHarness();
});
afterAll(() => h.close());

const APP_SECRET = "fake-meta-app-secret-for-tests";
const TUESDAY = nextWeekday(2);
const q = async (sql: string, params: unknown[] = []) => (await h.owner.query(sql, params)).rows;
let n = 0;
const phone = () => `+9198${String(Date.now() % 1_000_000).padStart(6, "0")}${String(++n % 100).padStart(2, "0")}`;
let hour = 10;
type Sent = { method: string; account: string; body: Record<string, unknown> };
type WaSalon = Salon & { wabaId: string; phoneNumberId: string };
type Log = { event: string; channel: string; recipient: string; body: string; link: string | null; status: string; payload: Record<string, unknown> | null };
const service = () => h.app.get(ReviewsService);

const logOf = (s: Salon, appointmentId: string) =>
  q("SELECT event, channel, recipient, body, link, status, payload FROM notification_log WHERE tenant_id = $1 AND appointment_id = $2 ORDER BY created_at, channel", [s.tenantId, appointmentId]) as Promise<Log[]>;
async function settled(s: Salon, appointmentId: string) {
  for (let i = 0; i < 100 && (await logOf(s, appointmentId)).some((l) => l.status === "queued"); i++) await new Promise((r) => setTimeout(r, 50));
  return logOf(s, appointmentId);
}
const sent = async (s: WaSalon) => ((await call(h, "GET", `/dev/channels?provider=whatsapp&account=${s.phoneNumberId}`)).body as { data: Sent[] }).data.filter((c) => c.method === "messages").reverse();
const hook = (s: WaSalon, value: Record<string, unknown>) => {
  const payload = JSON.stringify({ object: "whatsapp_business_account", entry: [{ id: s.wabaId, changes: [{ field: "messages", value: { messaging_product: "whatsapp", metadata: { display_phone_number: "15550000000", phone_number_id: s.phoneNumberId }, ...value } }] }] });
  return h.app.inject({ method: "POST", url: "/api/v1/hooks/whatsapp", headers: { "content-type": "application/json", "x-hub-signature-256": `sha256=${createHmac("sha256", APP_SECRET).update(payload).digest("hex")}` }, payload });
};
const tap = (s: WaSalon, from: string, payload: string, text = "⭐⭐⭐⭐⭐ Loved it") =>
  hook(s, { contacts: [{ profile: { name: "Maya" }, wa_id: from.slice(1) }], messages: [{ from: from.slice(1), id: `wamid.${Math.random()}`, timestamp: String(Math.floor(Date.now() / 1000)), type: "button", button: { text, payload } }] });
/** The salon's free-text answers to `mobile`, newest last (sent off the webhook, so waited for). */
async function answers(s: WaSalon, mobile: string, count: number) {
  let out: string[] = [];
  for (let i = 0; i < 100; i++) {
    out = (await sent(s)).filter((c) => c.body.type === "text" && c.body.to === mobile.slice(1)).map((c) => (c.body.text as { body: string }).body);
    if (out.length >= count) break;
    await new Promise((r) => setTimeout(r, 50));
  }
  return out;
}

/** A salon with WhatsApp connected and its English review request approved by Meta. */
async function waSalon(): Promise<WaSalon> {
  const s = await salonIn(h);
  const su = (await call(h, "POST", "/dev/whatsapp/signup", { origin: null, body: {} })).body as { code: string; wabaId: string; phoneNumberId: string };
  expect((await call(h, "POST", "/whatsapp/embedded-signup", { token: s.token, body: su })).status).toBe(200);
  expect((await call(h, "POST", "/whatsapp/templates/review_request/submit?locale=en", { token: s.token })).status).toBe(200);
  expect((await call(h, "POST", "/dev/whatsapp/template-review", { origin: null, body: { wabaId: su.wabaId, name: "review_request_v1", language: "en", event: "APPROVED" } })).status).toBe(200);
  return { ...s, wabaId: su.wabaId, phoneNumberId: su.phoneNumberId };
}
/** A visit the salon has completed, for a client with these details; its review request not yet sent. */
async function visit(s: Salon, client: Record<string, unknown>, opts: { complete?: boolean } = {}) {
  const c = client.id ? { body: client } : await call(h, "POST", "/clients", { token: s.token, body: { firstName: "Maya", lastName: "Patel", ...client } });
  if (!c.body.id) throw new Error(`client: ${JSON.stringify(c.body)}`);
  const time = `${String((hour++ % 10) + 10).padStart(2, "0")}:00`;
  const r = await call(h, "POST", "/appointments", { token: s.token, body: { serviceIds: [s.svc.cut], staffId: s.staff[0], startsAt: at(TUESDAY, time), clientId: c.body.id } });
  if (r.status !== 201) throw new Error(`book: ${r.status} ${JSON.stringify(r.body)}`);
  const id = r.body.id as string;
  if (opts.complete !== false) expect((await call(h, "POST", `/appointments/${id}/complete`, { token: s.token, body: {} })).status).toBe(200);
  return id;
}
const settings = async (s: Salon, over: Record<string, unknown>) => {
  const cur = (await call(h, "GET", "/booking-settings", { token: s.token })).body;
  return call(h, "PUT", "/booking-settings", { token: s.token, body: { ...cur, ...over } });
};
const reviewOf = async (appointmentId: string) => (await q("SELECT rating, source, is_public, comment FROM reviews WHERE appointment_id = $1", [appointmentId]))[0] ?? null;

describe("the review request on WhatsApp", () => {
  it("the template carries five rating buttons; the request goes by WhatsApp with each button's stars and visit, and by email", async () => {
    const s = await waSalon();
    const [tpl] = await q("SELECT category, components FROM wa_templates WHERE tenant_id = $1 AND event_key = 'review_request'", [s.tenantId]);
    expect(tpl.category).toBe("utility");
    const buttons = (tpl.components.meta as Array<{ type: string; buttons?: Array<{ type: string; text: string }> }>).find((c) => c.type === "BUTTONS")!.buttons!;
    expect(buttons.map((b) => [b.type, b.text])).toEqual(["⭐⭐⭐⭐⭐ Loved it", "⭐⭐⭐⭐ Good", "⭐⭐⭐ OK", "⭐⭐ Not great", "⭐ Bad"].map((t) => ["QUICK_REPLY", t]));

    const mobile = phone();
    const email = uniqueEmail("wa-review");
    const id = await visit(s, { phone: mobile, email, optInWhatsapp: true });
    expect(await service().request(s.tenantId, id)).toBe("sent");
    const log = await settled(s, id);
    const wa = log.find((l) => l.event === "review_request")!;
    expect([wa.channel, wa.recipient, wa.status]).toEqual(["whatsapp", mobile, "sent"]);
    expect(wa.body).toMatch(/^Hi Maya, how was your Cut with Asha\?/);
    const payloads = [5, 4, 3, 2, 1].map((r) => `rate:${r}:${id}`);
    expect(wa.payload).toMatchObject({ template: "review_request_v1", language: "en", buttons: payloads });
    const comps = ((await sent(s)).at(-1)!.body.template as { components: Array<Record<string, unknown>> }).components;
    expect(comps.slice(1)).toEqual(payloads.map((payload, i) => ({ type: "button", sub_type: "quick_reply", index: String(i), parameters: [{ type: "payload", payload }] })));
    // The email with the review link still goes.
    let mail = null;
    for (let i = 0; i < 100 && !mail; i++) {
      mail = await lastMail(h, email, "review_request");
      if (!mail) await new Promise((r) => setTimeout(r, 50));
    }
    expect(mail).not.toBeNull();
  });

  it("no WhatsApp: a text with the review link; no email and no phone: not asked", async () => {
    const s = await waSalon();
    const mobile = phone();
    const id = await visit(s, { phone: mobile });
    expect(await service().request(s.tenantId, id)).toBe("sent");
    const sms = (await settled(s, id)).find((l) => l.event === "review_request");
    expect([sms!.event, sms!.channel, sms!.recipient]).toEqual(["review_request", "sms", mobile]);
    expect(sms!.link).toMatch(new RegExp(`/review/[^/]+/[A-Z0-9]+\\?token=${service().keyFor(s.tenantId, id)}$`));

    const nobody = await visit(s, { phone: phone() });
    await q("UPDATE clients SET phone_e164 = NULL, email = NULL WHERE id = (SELECT client_id FROM appointments WHERE id = $1)", [nobody]);
    expect(await service().request(s.tenantId, nobody)).toBe("skipped");
  });
});

describe("a rating tapped in WhatsApp", () => {
  it("5 stars: a private review from WhatsApp, and the client is offered the salon's Google page; a second tap is thanked", async () => {
    const s = await waSalon();
    expect((await settings(s, { googleReviewUrl: "https://g.page/r/glow/review" })).status).toBe(200);
    const mobile = phone();
    const id = await visit(s, { phone: mobile, optInWhatsapp: true });
    expect((await tap(s, mobile, `rate:5:${id}`)).statusCode).toBe(200);
    expect(await answers(s, mobile, 1)).toEqual([expect.stringMatching(/^Thank you, Maya! Would you share it on Google too\? .+: https:\/\/g\.page\/r\/glow\/review$/)]);
    expect(await reviewOf(id)).toEqual({ rating: 5, source: "whatsapp", is_public: false, comment: null });
    const [audit] = await q("SELECT user_id, diff FROM audit_logs WHERE tenant_id = $1 AND action = 'review.create'", [s.tenantId]);
    expect(audit).toMatchObject({ user_id: null, diff: { rating: 5, source: "whatsapp", isPublic: false } });
    // The tap shows in the Inbox, for the team.
    const [m] = await q("SELECT m.body FROM messages m JOIN conversations c ON c.id = m.conversation_id WHERE c.tenant_id = $1 AND c.channel = 'whatsapp'", [s.tenantId]);
    expect(m.body).toBe("⭐⭐⭐⭐⭐ Loved it");

    await tap(s, mobile, `rate:1:${id}`, "⭐ Bad");
    expect((await answers(s, mobile, 2)).at(-1)).toBe("You've already rated this visit. Thank you!");
    expect((await reviewOf(id))!.rating).toBe(5);
  });

  it("1 star: a task to call them back, the owners' bell, a sorry, and the AI leaves the chat to the team", async () => {
    const s = await waSalon();
    const mobile = phone();
    const id = await visit(s, { phone: mobile, optInWhatsapp: true });
    // From a number that isn't the visit's client: ignored.
    await tap(s, phone(), `rate:1:${id}`, "⭐ Bad");
    await new Promise((r) => setTimeout(r, 200));
    expect(await reviewOf(id)).toBeNull();

    await tap(s, mobile, `rate:1:${id}`, "⭐ Bad");
    expect(await answers(s, mobile, 1)).toEqual([expect.stringMatching(/^We're sorry, Maya\. Someone from .+ will be in touch to make it right\./)]);
    expect((await reviewOf(id))!.rating).toBe(1);
    const [task] = await q("SELECT title, priority FROM tasks WHERE tenant_id = $1 AND appointment_id = $2", [s.tenantId, id]);
    expect(task).toEqual({ title: "Maya rated their visit 1★: call them back", priority: "high" });
    const bell = await call(h, "GET", "/notifications", { token: s.token });
    expect(bell.body.data).toEqual(expect.arrayContaining([expect.objectContaining({ type: "review_unhappy", title: "Maya rated their visit 1★", link: "/reviews", read: false })]));
    const [paused] = await q("SELECT w.bot_paused_until FROM wa_sessions w JOIN conversations c ON c.id = w.conversation_id WHERE c.tenant_id = $1", [s.tenantId]);
    expect(new Date(paused.bot_paused_until).getTime()).toBeGreaterThan(Date.now());
  });

  it("3 stars thanks them; a visit not completed yet can't be rated", async () => {
    const s = await waSalon();
    const mobile = phone();
    const ok = await visit(s, { phone: mobile, optInWhatsapp: true });
    await tap(s, mobile, `rate:3:${ok}`, "⭐⭐⭐ OK");
    expect(await answers(s, mobile, 1)).toEqual(["Thank you for your rating, Maya! Anything else you'd like to tell us, just reply here."]);
    expect(await q("SELECT 1 FROM tasks WHERE appointment_id = $1", [ok])).toEqual([]);

    const clientId = (await q("SELECT client_id FROM appointments WHERE id = $1", [ok]))[0].client_id;
    const ahead = await visit(s, { id: clientId }, { complete: false });
    await tap(s, mobile, `rate:5:${ahead}`);
    expect((await answers(s, mobile, 2)).at(-1)).toBe("This visit can't be rated any more. Thank you all the same!");
    expect(await reviewOf(ahead)).toBeNull();
  });
});
